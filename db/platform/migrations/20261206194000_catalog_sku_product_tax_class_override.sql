-- Per-product taxClass and per-SKU taxClassOverride on governed catalogue drafts and publications (MV-5 / SC-4).


CREATE OR REPLACE FUNCTION public.catalog_draft_apply(p_canonical_command text, p_fingerprint text, p_actor_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c jsonb; p jsonb; s jsonb; operation jsonb; expectation jsonb; h public.catalog_draft_heads%ROWTYPE;
  receipt public.catalog_draft_command_receipts%ROWTYPE; reserved public.catalog_draft_sku_reservations%ROWTYPE;
  d uuid; product uuid; sku uuid; key text; action text; expected integer; next_revision integer;
  actor text; state text; code_value text; inputs jsonb; content jsonb; claim jsonb; allowed text[]; valid_v4 boolean; prior_version jsonb;
  trim_space constant text := chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||
    chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||chr(8199)||
    chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||chr(8239)||chr(8287)||chr(12288)||chr(65279);
BEGIN
  actor := p_actor_id; IF actor IS NULL OR actor <> btrim(actor) OR length(actor) NOT BETWEEN 1 AND 240 THEN RAISE EXCEPTION 'catalog_draft_actor_required' USING ERRCODE='42501'; END IF;
  IF p_canonical_command IS NULL OR octet_length(p_canonical_command) NOT BETWEEN 2 AND 1048576
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
    OR encode(sha256(convert_to(p_canonical_command, 'UTF8')), 'hex') <> p_fingerprint THEN
    RETURN jsonb_build_object('outcome','validation_issue','reason','command_fingerprint_invalid');
  END IF;
  c := p_canonical_command::jsonb;
  IF jsonb_typeof(c) IS DISTINCT FROM 'object' OR c->'schemaVersion' NOT IN ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb) OR NOT (c ? 'schemaVersion')
    OR c->>'action' IS NULL OR (c->>'action' NOT IN ('create','revise','abandon') AND NOT (c->'schemaVersion' IN ('2'::jsonb, '3'::jsonb, '4'::jsonb) AND c->>'action' = 'resume'))
    OR jsonb_typeof(c->'draftId') IS DISTINCT FROM 'string'
    OR jsonb_typeof(c->'commandKey') IS DISTINCT FROM 'string' OR length(c->>'commandKey') NOT BETWEEN 1 AND 240
    OR btrim(c->>'commandKey') <> c->>'commandKey'
    OR jsonb_typeof(c->'expectedRevision') IS DISTINCT FROM 'number'
    OR c->>'expectedRevision' !~ '^(0|[1-9][0-9]*)$'
    OR EXISTS (SELECT FROM jsonb_object_keys(c) k WHERE k NOT IN ('schemaVersion','action','draftId','commandKey','expectedRevision','payload')) THEN
    RETURN jsonb_build_object('outcome','validation_issue','reason','command_invalid');
  END IF;
  d := (c->>'draftId')::uuid; key := c->>'commandKey'; action := c->>'action'; expected := (c->>'expectedRevision')::integer;
  IF expected > 2147483646 THEN RETURN jsonb_build_object('outcome','validation_issue','reason','revision_limit'); END IF;
  IF d::text <> c->>'draftId' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','command_invalid'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog-draft:' || d::text, 0));
  SELECT * INTO receipt FROM public.catalog_draft_command_receipts WHERE draft_id = d AND command_key = key;
  IF FOUND THEN
    IF receipt.fingerprint <> p_fingerprint THEN
      RETURN jsonb_build_object('outcome','conflict','reason','command_key_reused');
    END IF;
    IF public.catalog_draft_record(d,receipt.revision)->>'actorId' <> actor THEN RETURN jsonb_build_object('outcome','unauthorized','reason','operator_mismatch'); END IF;
    RETURN jsonb_build_object('outcome','replayed','record',public.catalog_draft_record(d, receipt.revision));
  END IF;
  IF c->'schemaVersion'='4'::jsonb AND (key<>btrim(key,trim_space)
   OR char_length(key)+(SELECT count(*) FROM regexp_split_to_table(key,'') ch WHERE octet_length(ch)=4)>240) THEN
    RETURN jsonb_build_object('outcome','validation_issue','reason','command_invalid');
  END IF;
  SELECT * INTO h FROM public.catalog_draft_heads WHERE draft_id = d FOR UPDATE;
  IF (action = 'create' AND (FOUND OR expected <> 0)) OR (action <> 'create' AND (NOT FOUND OR expected <> h.revision)) THEN
    RETURN jsonb_build_object('outcome','conflict','reason','revision_conflict','currentRevision',coalesce(h.revision,0));
  END IF;
  IF h.status = 'abandoned' AND action <> 'resume' THEN RETURN jsonb_build_object('outcome','conflict','reason','draft_abandoned','currentRevision',h.revision); END IF;
  IF action = 'resume' AND h.status <> 'abandoned' THEN RETURN jsonb_build_object('outcome','conflict','reason','draft_not_abandoned','currentRevision',h.revision); END IF;
  IF action <> 'create' THEN
    SELECT payload->'schemaVersion' INTO prior_version FROM public.catalog_draft_revisions
    WHERE draft_id=d AND revision=h.revision;
    IF (prior_version='4'::jsonb AND c->'schemaVersion'<>'4'::jsonb)
      OR (c->'schemaVersion'='4'::jsonb AND action IN ('abandon','resume') AND prior_version IS DISTINCT FROM '4'::jsonb) THEN
      RETURN jsonb_build_object('outcome','validation_issue','reason','command_invalid');
    END IF;
  END IF;
  next_revision := coalesce(h.revision,0) + 1;
  state := CASE WHEN action = 'abandon' THEN 'abandoned' ELSE 'open' END;
  IF action IN ('abandon','resume') THEN
    IF c ? 'payload' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','abandon_payload_invalid'); END IF;
    SELECT payload INTO p FROM public.catalog_draft_revisions WHERE draft_id = d AND revision = h.revision;
    product := h.product_id;
  ELSE
    p := c->'payload';
    IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR p->'schemaVersion' IS DISTINCT FROM c->'schemaVersion'
      OR jsonb_typeof(p->'product') IS DISTINCT FROM 'object' OR jsonb_typeof(p->'skus') IS DISTINCT FROM 'array'
      OR jsonb_typeof(p->'product'->'id') IS DISTINCT FROM 'string'
      OR jsonb_typeof(p->'product'->'type') IS DISTINCT FROM 'object'
      OR jsonb_typeof(p->'product'->'type'->'key') IS DISTINCT FROM 'string'
      OR p->'product'->'type'->>'key' !~ '^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$'
      OR jsonb_typeof(p->'product'->'type'->'version') IS DISTINCT FROM 'number'
      OR p->'product'->'type'->>'version' !~ '^[1-9][0-9]*$'
      OR jsonb_typeof(p->'product'->'dimensions') IS DISTINCT FROM 'array'
      OR jsonb_array_length(p->'product'->'dimensions') > 16 OR jsonb_array_length(p->'skus') > 10000 THEN
      RETURN jsonb_build_object('outcome','validation_issue','reason','payload_invalid');
    END IF;
    IF c->'schemaVersion' IN ('2'::jsonb, '3'::jsonb, '4'::jsonb) THEN
      IF EXISTS (SELECT FROM jsonb_object_keys(p) k WHERE k NOT IN ('schemaVersion','product','skus') AND NOT (c->'schemaVersion' IN ('3'::jsonb, '4'::jsonb) AND k = 'publication'))
        OR EXISTS (SELECT FROM jsonb_object_keys(p->'product') k WHERE k NOT IN ('id','type','slug','primarySkuId','dimensions','sharedContent','documentRevision','attributes') AND NOT (c->'schemaVersion'='4'::jsonb AND k='taxClass'))
        OR (p->'product' ? 'attributes' AND jsonb_typeof(p->'product'->'attributes') IS DISTINCT FROM 'object')
        OR (c->'schemaVersion'='4'::jsonb AND p->'product' ? 'taxClass' AND p->'product'->'taxClass' IS DISTINCT FROM 'null'::jsonb AND (jsonb_typeof(p->'product'->'taxClass') IS DISTINCT FROM 'string' OR char_length(p->'product'->>'taxClass')+(SELECT count(*) FROM regexp_split_to_table(p->'product'->>'taxClass','') ch WHERE octet_length(ch)=4) NOT BETWEEN 1 AND 120)) THEN
        RETURN jsonb_build_object('outcome','validation_issue','reason','payload_invalid');
      END IF;
    END IF;
    IF c->'schemaVersion' IN ('3'::jsonb, '4'::jsonb) THEN
      inputs := p->'publication'; content := p->'product'->'sharedContent';
      IF jsonb_typeof(inputs) IS DISTINCT FROM 'object' OR jsonb_typeof(content) IS DISTINCT FROM 'object' THEN
        RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
      END IF;
      IF inputs->>'kind' IS NULL OR inputs->>'kind' NOT IN ('release','compensation')
        OR jsonb_typeof(inputs->'operations') IS DISTINCT FROM 'array' OR jsonb_typeof(inputs->'evidence') IS DISTINCT FROM 'object'
        OR EXISTS (SELECT FROM jsonb_object_keys(inputs) k WHERE k NOT IN ('kind','operations','evidence'))
        OR content->'schemaVersion' IS DISTINCT FROM '1'::jsonb OR content->>'catalogAction' IS NULL
        OR content->>'catalogAction' NOT IN ('create','revise') OR jsonb_typeof(content->'presentation') IS DISTINCT FROM 'object'
        OR jsonb_typeof(content->'offerMemberships') IS DISTINCT FROM 'array'
        OR jsonb_typeof(content->'requestedModes') IS DISTINCT FROM 'array'
        OR jsonb_typeof(content->'publicationSkus') IS DISTINCT FROM 'array'
        OR (content ? 'document' AND jsonb_typeof(content->'document') IS DISTINCT FROM 'object')
        OR EXISTS (SELECT FROM jsonb_object_keys(content) k WHERE k NOT IN ('schemaVersion','catalogAction','document','presentation','offerMemberships','requestedModes','publicationSkus')) THEN
        RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
      END IF;
      FOR code_value IN SELECT unnest(ARRAY['offerMemberships','requestedModes','publicationSkus']) LOOP
        IF jsonb_array_length(content->code_value) > 10000 THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
        FOR claim IN SELECT value FROM jsonb_array_elements(content->code_value) LOOP
          IF jsonb_typeof(claim) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
          allowed := CASE code_value WHEN 'offerMemberships' THEN ARRAY['skuCode','offerVersion','admitted']
            WHEN 'requestedModes' THEN ARRAY['skuCode','modes'] ELSE ARRAY['skuCode','title','minQuantity','isAddon','facts'] END;
          IF NOT (claim ?& allowed) OR EXISTS (SELECT FROM jsonb_object_keys(claim) k WHERE NOT (k = ANY(allowed))) THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
          END IF;
        END LOOP;
      END LOOP;
      IF EXISTS (SELECT FROM jsonb_object_keys(inputs->'evidence') k WHERE k NOT IN ('drafts','media')) THEN
        RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
      END IF;
      FOR code_value IN SELECT unnest(ARRAY['drafts','media']) LOOP
        IF NOT (inputs->'evidence' ? code_value) THEN CONTINUE; END IF;
        IF jsonb_typeof(inputs->'evidence'->code_value) IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
        IF jsonb_array_length(inputs->'evidence'->code_value) < 1 OR (code_value = 'drafts' AND jsonb_array_length(inputs->'evidence'->code_value) > 100) THEN
          RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
        END IF;
        FOR claim IN SELECT value FROM jsonb_array_elements(inputs->'evidence'->code_value) LOOP
          IF jsonb_typeof(claim) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
          allowed := CASE code_value WHEN 'drafts' THEN ARRAY['draftId','revision','commandKey','fingerprint'] ELSE ARRAY['skuCode','mediaRef','assetRefs','revisionDigest'] END;
          IF NOT (claim ?& allowed) OR EXISTS (SELECT FROM jsonb_object_keys(claim) k WHERE NOT (k = ANY(allowed))) THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
          END IF;
        END LOOP;
      END LOOP;
      FOR operation IN SELECT value FROM jsonb_array_elements(inputs->'operations') LOOP
        IF jsonb_typeof(operation) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
        allowed := CASE operation->>'op'
          WHEN 'create_product' THEN ARRAY['op','productId','productSlug','name']
          WHEN 'register_document_revision' THEN ARRAY['op','productSlug','revisionId','revisionNo','documentRef','sourceRef','canonicalText','digest','provenance']
          WHEN 'create_sku' THEN ARRAY['op','skuId','skuCode','productSlug','documentRevisionNo','title','minQuantity','isAddon','facts']
          WHEN 'create_identifier' THEN ARRAY['op','skuCode','scheme','issuer','value','packagingLevel','quantity','isPrimary','label','sourceRef']
          WHEN 'set_eligibility' THEN ARRAY['op','skuCode','sellableStandalone','sellableInSubscription']
          WHEN 'set_sku_status' THEN ARRAY['op','skuCode','status']
          WHEN 'move_document_pointer' THEN ARRAY['op','productSlug','documentRevisionNo']
          WHEN 'set_primary_sku' THEN ARRAY['op','productSlug','skuCode']
          WHEN 'set_product_status' THEN ARRAY['op','productSlug','status']
          WHEN 'set_offer_membership' THEN ARRAY['op','skuCode','offerVersion','admitted']
          WHEN 'set_product_presentation' THEN ARRAY['op','productSlug','presentation']
          WHEN 'set_sku_metadata' THEN ARRAY['op','skuCode','logisticsRef']
          WHEN 'set_product_lifecycle' THEN CASE WHEN c->'schemaVersion'='4'::jsonb THEN ARRAY['op','productSlug','expectedState','state','children'] ELSE NULL END
          WHEN 'set_sku_lifecycle' THEN CASE WHEN c->'schemaVersion'='4'::jsonb THEN ARRAY['op','skuCode','expectedState','state'] ELSE NULL END
          WHEN 'restore_product' THEN CASE WHEN c->'schemaVersion'='4'::jsonb THEN ARRAY['op','productSlug','expectedState'] ELSE NULL END
          WHEN 'restore_sku' THEN CASE WHEN c->'schemaVersion'='4'::jsonb THEN ARRAY['op','skuCode','expectedState'] ELSE NULL END
          WHEN 'set_derived_sku_facts' THEN ARRAY['op','skuCode','documentRevisionNo','netContent','facts'] ELSE NULL END;
        IF allowed IS NULL OR NOT (operation ?& allowed) OR EXISTS (SELECT FROM jsonb_object_keys(operation) k WHERE NOT (k = ANY(allowed))) THEN
          RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
        END IF;
        IF c->'schemaVersion'='4'::jsonb AND operation->>'op' IN ('set_product_status','set_sku_status') THEN
          RETURN jsonb_build_object('outcome','validation_issue','reason','catalog_lifecycle_raw_status_fenced'); END IF;
        IF operation->>'op' = 'register_document_revision' THEN
          claim := operation->'provenance';
          IF jsonb_typeof(claim) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid'); END IF;
          allowed := CASE claim->>'source' WHEN 'current_draft' THEN ARRAY['source']
            WHEN 'retained_draft' THEN ARRAY['source','draftId','draftRevision','draftCommandKey','draftFingerprint'] ELSE NULL END;
          IF allowed IS NULL OR NOT (claim ?& allowed) OR EXISTS (SELECT FROM jsonb_object_keys(claim) k WHERE NOT (k = ANY(allowed))) THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
          END IF;
        END IF;
      END LOOP;
      IF c->'schemaVersion'='4'::jsonb THEN
        -- Keep validation inside the existing invoker and its draft-role ACL.
        valid_v4 := false;
        <<v4_grammar>>
        DECLARE
          op jsonb; child jsonb; evidence jsonb; asset jsonb; previous text; verb text; ref_text text; logistics jsonb;
          previous_asset integer[]; asset_key integer[];
          uuid_shape constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
          code_shape constant text := '^[A-Za-z0-9._:-]{1,160}$';
        BEGIN
          FOR op IN SELECT value FROM jsonb_array_elements(inputs->'operations') LOOP
           verb := op->>'op';
           IF (op ? 'productSlug' AND (jsonb_typeof(op->'productSlug') IS DISTINCT FROM 'string'
             OR op->>'productSlug' !~ '^[a-z0-9][a-z0-9_-]{0,63}$'))
            OR (op ? 'skuCode' AND (jsonb_typeof(op->'skuCode') IS DISTINCT FROM 'string' OR op->>'skuCode' !~ code_shape)) THEN EXIT v4_grammar; END IF;
           IF verb='set_eligibility' AND (jsonb_typeof(op->'sellableStandalone') IS DISTINCT FROM 'boolean'
             OR jsonb_typeof(op->'sellableInSubscription') IS DISTINCT FROM 'boolean') THEN EXIT v4_grammar; END IF;
           IF verb IN ('set_product_lifecycle','set_sku_lifecycle') AND
            (coalesce(op->>'expectedState','') NOT IN ('draft','active','withdrawn','archived')
             OR coalesce(op->>'state','') NOT IN ('active','withdrawn','archived')) THEN EXIT v4_grammar; END IF;
           IF verb IN ('restore_product','restore_sku') AND op->'expectedState' IS DISTINCT FROM '"withdrawn"'::jsonb THEN EXIT v4_grammar; END IF;
           IF verb='set_product_lifecycle' THEN
            IF jsonb_typeof(op->'children') IS DISTINCT FROM 'array' THEN EXIT v4_grammar; END IF;
            IF jsonb_array_length(op->'children')>50000 THEN EXIT v4_grammar; END IF;
            previous := NULL;
            FOR child IN SELECT value FROM jsonb_array_elements(op->'children') LOOP
             IF jsonb_typeof(child) IS DISTINCT FROM 'object' OR child - ARRAY['skuCode','expectedState'] <> '{}'::jsonb
              OR jsonb_typeof(child->'skuCode') IS DISTINCT FROM 'string' OR child->>'skuCode' !~ code_shape
              OR coalesce(child->>'expectedState','') NOT IN ('draft','active','withdrawn','archived')
              OR previous COLLATE "C">=child->>'skuCode' COLLATE "C" THEN EXIT v4_grammar; END IF;
             previous := child->>'skuCode';
            END LOOP;
           END IF;
           IF (verb='restore_sku' OR verb='set_sku_lifecycle' AND op->>'state'='active')
             AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(inputs->'operations') e
               WHERE e->>'op'='set_eligibility' AND e->'skuCode'=op->'skuCode'
                AND (e->'sellableStandalone'='true'::jsonb OR e->'sellableInSubscription'='true'::jsonb)) THEN EXIT v4_grammar; END IF;
          END LOOP;
          IF EXISTS(SELECT 1 FROM jsonb_array_elements(inputs#>'{evidence,drafts}') e GROUP BY e->>'draftId' HAVING count(*)>1)
           OR EXISTS(SELECT 1 FROM jsonb_array_elements(inputs#>'{evidence,media}') e GROUP BY e->>'skuCode' HAVING count(*)>1) THEN EXIT v4_grammar; END IF;
          FOR evidence IN SELECT value FROM jsonb_array_elements(inputs#>'{evidence,drafts}') LOOP
           IF jsonb_typeof(evidence->'draftId') IS DISTINCT FROM 'string' OR evidence->>'draftId' !~ uuid_shape
            OR jsonb_typeof(evidence->'revision') IS DISTINCT FROM 'number' OR evidence->>'revision' !~ '^[1-9][0-9]{0,9}$'
            OR jsonb_typeof(evidence->'commandKey') IS DISTINCT FROM 'string'
            OR jsonb_typeof(evidence->'fingerprint') IS DISTINCT FROM 'string' OR evidence->>'fingerprint' !~ '^[a-f0-9]{64}$' THEN EXIT v4_grammar; END IF;
           IF (evidence->>'revision')::bigint>2147483647 THEN EXIT v4_grammar; END IF;
          END LOOP;
          FOR evidence IN SELECT value FROM jsonb_array_elements(inputs#>'{evidence,media}') LOOP
           IF jsonb_typeof(evidence->'skuCode') IS DISTINCT FROM 'string' OR evidence->>'skuCode' !~ code_shape
            OR jsonb_typeof(evidence->'mediaRef') IS DISTINCT FROM 'string'
            OR jsonb_typeof(evidence->'revisionDigest') IS DISTINCT FROM 'string' OR evidence->>'revisionDigest' !~ '^[a-f0-9]{64}$'
            OR jsonb_typeof(evidence->'assetRefs') IS DISTINCT FROM 'array' THEN EXIT v4_grammar; END IF;
           IF jsonb_array_length(evidence->'assetRefs')>32 THEN EXIT v4_grammar; END IF;
           previous_asset := NULL;
           FOR asset IN SELECT value FROM jsonb_array_elements(evidence->'assetRefs') LOOP
            IF jsonb_typeof(asset) IS DISTINCT FROM 'string' THEN EXIT v4_grammar; END IF;
            -- The invoker draft path uses built-ins only, with the same UTF-16
            -- order as the catalogue's canonical and retained-fact checks.
            SELECT ARRAY(SELECT CASE WHEN scalar>65535 THEN scalar-10240 WHEN scalar>=57344 THEN scalar+1046528 ELSE scalar END
             FROM (SELECT ascii(ch) AS scalar,n FROM regexp_split_to_table(asset#>>'{}','') WITH ORDINALITY c(ch,n)) units ORDER BY n) INTO asset_key;
            IF previous_asset>=asset_key THEN EXIT v4_grammar; END IF;
            previous_asset := asset_key;
           END LOOP;
          END LOOP;
          IF EXISTS(SELECT 1 FROM jsonb_array_elements(p->'skus') a
            WHERE a ? 'assetRefs' AND CASE WHEN jsonb_typeof(a->'assetRefs')='array'
                 THEN jsonb_array_length(a->'assetRefs')>32 OR EXISTS(
                   SELECT 1 FROM jsonb_array_elements(a->'assetRefs') r WHERE jsonb_typeof(r)<>'string')
                 ELSE true END) THEN EXIT v4_grammar; END IF;
          -- The draft wire bounds references in UTF-16 and uses JavaScript trim.
          FOR ref_text IN
            SELECT e->>'commandKey' FROM jsonb_array_elements(inputs#>'{evidence,drafts}') e
            UNION ALL SELECT e->>'mediaRef' FROM jsonb_array_elements(inputs#>'{evidence,media}') e
            UNION ALL SELECT a#>>'{}' FROM jsonb_array_elements(inputs#>'{evidence,media}') e,
              LATERAL jsonb_array_elements(e->'assetRefs') a
            UNION ALL SELECT r#>>'{}' FROM jsonb_array_elements(p->'skus') a, LATERAL jsonb_array_elements(a->'assetRefs') r
          LOOP
            IF ref_text='' OR ref_text<>btrim(ref_text,trim_space)
             OR char_length(ref_text)+(SELECT count(*) FROM regexp_split_to_table(ref_text,'') ch WHERE octet_length(ch)=4)>240
            THEN EXIT v4_grammar; END IF;
          END LOOP;
          FOR logistics IN
            SELECT a->'logisticsRef' FROM jsonb_array_elements(p->'skus') a WHERE a ? 'logisticsRef'
            UNION ALL SELECT o->'logisticsRef' FROM jsonb_array_elements(inputs->'operations') o
             WHERE o->>'op'='set_sku_metadata' AND o->'logisticsRef'<>'null'::jsonb
          LOOP
            IF jsonb_typeof(logistics) IS DISTINCT FROM 'string'
             OR logistics#>>'{}'='' OR logistics#>>'{}'<>btrim(logistics#>>'{}',trim_space)
             OR char_length(logistics#>>'{}')+(SELECT count(*) FROM regexp_split_to_table(logistics#>>'{}','') ch WHERE octet_length(ch)=4)>240 THEN EXIT v4_grammar; END IF;
          END LOOP;
          valid_v4 := true;
        END v4_grammar;
        IF NOT valid_v4 THEN
          RETURN jsonb_build_object('outcome','validation_issue','reason','publication_inputs_invalid');
        END IF;
      END IF;
    END IF;
    product := (p->'product'->>'id')::uuid;
    IF product::text <> p->'product'->>'id' OR (h.product_id IS NOT NULL AND h.product_id <> product)
      OR (p->'product' ? 'documentRevision' AND p->'product'->'documentRevision'->>'productId' IS DISTINCT FROM product::text)
      OR (p->'product' ? 'primarySkuId' AND NOT EXISTS (SELECT FROM jsonb_array_elements(p->'skus') x WHERE x->>'id' = p->'product'->>'primarySkuId')) THEN
      RETURN jsonb_build_object('outcome','validation_issue','reason','product_reference_invalid');
    END IF;
    IF EXISTS (SELECT FROM jsonb_array_elements(p->'skus') x GROUP BY x->>'id' HAVING count(*) > 1)
      OR EXISTS (SELECT FROM jsonb_array_elements(p->'skus') x WHERE x ? 'code' GROUP BY x->>'code' HAVING count(*) > 1) THEN
      RETURN jsonb_build_object('outcome','validation_issue','reason','sku_identity_duplicate');
    END IF;
    FOR s IN SELECT value FROM jsonb_array_elements(p->'skus') LOOP
      IF jsonb_typeof(s) IS DISTINCT FROM 'object' OR jsonb_typeof(s->'id') IS DISTINCT FROM 'string'
        OR s->>'productId' IS DISTINCT FROM product::text OR s ? 'sharedContent'
        OR jsonb_typeof(s->'options') IS DISTINCT FROM 'object'
        OR (s ? 'code' AND (jsonb_typeof(s->'code') IS DISTINCT FROM 'string' OR length(s->>'code') NOT BETWEEN 1 AND 160 OR btrim(s->>'code') <> s->>'code' OR s->>'code' !~ '^[A-Za-z0-9._:-]+$')) THEN
        RETURN jsonb_build_object('outcome','validation_issue','reason','sku_reference_invalid');
      END IF;
      IF c->'schemaVersion' IN ('2'::jsonb, '3'::jsonb, '4'::jsonb) THEN
        IF EXISTS (SELECT FROM jsonb_object_keys(s) k WHERE k NOT IN ('id','productId','code','options','netContent','identifiers','assetRefs','grossMass','logisticsRef','attributes','priceOperations') AND NOT (c->'schemaVersion'='4'::jsonb AND k='taxClassOverride'))
          OR (s ? 'attributes' AND jsonb_typeof(s->'attributes') IS DISTINCT FROM 'object')
          OR (s ? 'priceOperations' AND jsonb_typeof(s->'priceOperations') IS DISTINCT FROM 'array')
          OR (c->'schemaVersion'='4'::jsonb AND s ? 'taxClassOverride' AND s->'taxClassOverride' IS DISTINCT FROM 'null'::jsonb AND (jsonb_typeof(s->'taxClassOverride') IS DISTINCT FROM 'string' OR char_length(s->>'taxClassOverride')+(SELECT count(*) FROM regexp_split_to_table(s->>'taxClassOverride','') ch WHERE octet_length(ch)=4) NOT BETWEEN 1 AND 120)) THEN
          RETURN jsonb_build_object('outcome','validation_issue','reason','payload_invalid');
        END IF;
        FOR operation IN SELECT value FROM jsonb_array_elements(coalesce(s->'priceOperations','[]'::jsonb)) LOOP
          IF jsonb_typeof(operation) IS DISTINCT FROM 'object' OR jsonb_typeof(operation->'expected') IS DISTINCT FROM 'object' THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','price_operation_invalid');
          END IF;
          expectation := operation->'expected';
          IF EXISTS (SELECT FROM jsonb_object_keys(operation) k WHERE k NOT IN ('schemaVersion','commandKey','variantId','priceListId','mode','minQty','amountKind','unitPriceMinor','expected'))
            OR EXISTS (SELECT FROM jsonb_object_keys(expectation) k WHERE k NOT IN ('entryId','unitPriceMinor'))
            OR operation->'schemaVersion' IS DISTINCT FROM '1'::jsonb
            OR jsonb_typeof(operation->'commandKey') IS DISTINCT FROM 'string'
            OR length(operation->>'commandKey') NOT BETWEEN 1 AND 240 OR btrim(operation->>'commandKey') <> operation->>'commandKey'
            OR operation->>'variantId' IS DISTINCT FROM s->>'id'
            OR jsonb_typeof(operation->'priceListId') IS DISTINCT FROM 'string'
            OR operation->>'priceListId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR operation->'mode' IS DISTINCT FROM '"one_time"'::jsonb OR operation->'minQty' IS DISTINCT FROM '1'::jsonb
            OR operation->'amountKind' IS DISTINCT FROM '"gross"'::jsonb
            OR jsonb_typeof(operation->'unitPriceMinor') IS DISTINCT FROM 'number'
            OR operation->>'unitPriceMinor' !~ '^[1-9][0-9]{0,9}$'
            OR NOT (expectation ? 'entryId' AND expectation ? 'unitPriceMinor')
            OR NOT ((jsonb_typeof(expectation->'entryId') = 'null' AND jsonb_typeof(expectation->'unitPriceMinor') = 'null')
              OR (jsonb_typeof(expectation->'entryId') = 'string'
                AND expectation->>'entryId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                AND jsonb_typeof(expectation->'unitPriceMinor') = 'number' AND expectation->>'unitPriceMinor' ~ '^(0|[1-9][0-9]{0,9})$')) THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','price_operation_invalid');
          END IF;
          IF (operation->>'unitPriceMinor')::bigint > 2147483647 OR (expectation->>'unitPriceMinor')::bigint > 2147483647 THEN
            RETURN jsonb_build_object('outcome','validation_issue','reason','price_operation_invalid');
          END IF;
        END LOOP;
      END IF;
      sku := (s->>'id')::uuid;
      IF sku::text <> s->>'id' THEN RETURN jsonb_build_object('outcome','validation_issue','reason','sku_reference_invalid'); END IF;
      SELECT * INTO reserved FROM public.catalog_draft_sku_reservations WHERE sku_id = sku;
      IF FOUND AND (reserved.draft_id <> d OR reserved.product_id <> product OR (reserved.code IS NOT NULL AND reserved.code IS DISTINCT FROM s->>'code')) THEN
        RETURN jsonb_build_object('outcome','conflict','reason','sku_identity_reserved');
      END IF;
    END LOOP;
  END IF;
  -- The exception block rolls back every write if any cross-draft reservation loses a race.
  BEGIN
    IF action = 'create' THEN INSERT INTO public.catalog_draft_heads VALUES(d,product,next_revision,state);
    ELSE UPDATE public.catalog_draft_heads SET revision=next_revision,status=state WHERE draft_id=d; END IF;
    IF action IN ('create','revise') THEN
      FOR s IN SELECT value FROM jsonb_array_elements(p->'skus') LOOP
        INSERT INTO public.catalog_draft_sku_reservations(sku_id,draft_id,product_id,code)
          VALUES((s->>'id')::uuid,d,product,s->>'code') ON CONFLICT(sku_id) DO NOTHING;
        SELECT * INTO reserved FROM public.catalog_draft_sku_reservations WHERE sku_id=(s->>'id')::uuid FOR UPDATE;
        IF reserved.draft_id <> d OR reserved.product_id <> product OR (reserved.code IS NOT NULL AND reserved.code IS DISTINCT FROM s->>'code') THEN
          RAISE unique_violation USING MESSAGE='sku_identity_reserved';
        END IF;
        IF reserved.code IS NULL AND s ? 'code' THEN
          UPDATE public.catalog_draft_sku_reservations SET code=s->>'code' WHERE sku_id=(s->>'id')::uuid;
        END IF;
      END LOOP;
    END IF;
    INSERT INTO public.catalog_draft_revisions(draft_id,revision,product_id,status,payload,command_key,fingerprint,actor_id)
      VALUES(d,next_revision,product,state,p,key,p_fingerprint,actor);
    INSERT INTO public.catalog_draft_command_receipts VALUES(d,key,p_fingerprint,next_revision);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('outcome','conflict','reason','identity_reserved');
  END;
  RETURN jsonb_build_object('outcome','committed','record',public.catalog_draft_record(d,next_revision));
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN jsonb_build_object('outcome','validation_issue','reason','command_invalid');
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_product_facts(p_product uuid,product jsonb,p_live boolean) RETURNS void
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE content_problem text;
BEGIN
 IF jsonb_typeof(product) IS DISTINCT FROM 'object'
   OR NOT (product ?& ARRAY['id','slug','name','status','type','axes','attributes','primarySkuId','document','presentation','source','content'])
   OR product - ARRAY['id','slug','name','status','type','axes','attributes','primarySkuId','document','presentation','source','content'] - (CASE WHEN product->'schemaVersion'='3'::jsonb THEN ARRAY['schemaVersion', 'lifecycleState', 'definitionDigest', 'taxClass'] ELSE ARRAY[]::text[] END) <> '{}'::jsonb
   OR (product->'schemaVersion'='3'::jsonb AND (
    jsonb_typeof(product->'lifecycleState')='string'
    AND product->>'lifecycleState' IN ('draft','active','withdrawn','archived')
    AND product->>'status'=CASE WHEN product->>'lifecycleState'='withdrawn' THEN 'active' ELSE product->>'lifecycleState' END
    AND jsonb_typeof(product->'definitionDigest')='string'
    AND product->>'definitionDigest' ~ '^[a-f0-9]{64}$'
    AND (NOT (product ? 'taxClass') OR product->'taxClass'='null'::jsonb OR public.catalog_publication_text_valid(product->'taxClass',120,false) IS TRUE)
   ) IS DISTINCT FROM true)
   OR product->'id' IS DISTINCT FROM to_jsonb(p_product)
   OR jsonb_typeof(product->'slug') IS DISTINCT FROM 'string' OR product->>'slug'=''
   OR jsonb_typeof(product->'type') IS DISTINCT FROM 'object'
   OR (product->'type') - ARRAY['key','version'] <> '{}'::jsonb
   OR (CASE WHEN jsonb_typeof(product #> '{type,version}')='number' AND product #>> '{type,version}' ~ '^[1-9][0-9]{0,9}$'
      THEN (product #>> '{type,version}')::numeric>2147483647 ELSE true END)
   OR jsonb_typeof(product #> '{type,key}') IS DISTINCT FROM 'string' OR length(product #>> '{type,key}')>120
   OR product #>> '{type,key}' !~ '^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$'
   OR public.catalog_publication_text_valid(product->'name',500,false) IS DISTINCT FROM true
   OR jsonb_typeof(product->'primarySkuId') IS DISTINCT FROM 'string'
   OR product->>'primarySkuId' !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
   OR product->>'status' NOT IN ('draft','active','archived') OR product->>'status' IS NULL
   OR jsonb_typeof(product->'content') IS DISTINCT FROM 'object'
   OR NOT ((product->'content') ?& ARRAY['schemaVersion','catalogAction','presentation','offerMemberships','requestedModes','publicationSkus'])
   OR (product->'content') - ARRAY['schemaVersion','catalogAction','presentation','offerMemberships','requestedModes','publicationSkus'] <> '{}'::jsonb
   OR product #> '{content,schemaVersion}' IS DISTINCT FROM '1'::jsonb
   OR product #>> '{content,catalogAction}' NOT IN ('create','revise') OR product #>> '{content,catalogAction}' IS NULL
   OR jsonb_typeof(product #> '{content,presentation}') IS DISTINCT FROM 'object'
   OR jsonb_typeof(product #> '{content,offerMemberships}') IS DISTINCT FROM 'array'
   OR jsonb_typeof(product #> '{content,requestedModes}') IS DISTINCT FROM 'array'
   OR jsonb_typeof(product #> '{content,publicationSkus}') IS DISTINCT FROM 'array'
  THEN
  RAISE EXCEPTION 'catalog_publication_manifest_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_manifest_invalid';
 END IF;
 IF (CASE WHEN jsonb_typeof(product->'axes')='array' THEN jsonb_array_length(product->'axes')>16
   OR EXISTS (SELECT 1 FROM jsonb_array_elements(product->'axes') axis GROUP BY axis HAVING count(*)>1)
   OR EXISTS (SELECT 1 FROM jsonb_array_elements(product->'axes') axis WHERE jsonb_typeof(axis)<>'string'
      OR axis #>> '{}' !~ '^[a-z][a-z0-9_-]{0,63}$' OR axis #>> '{}' IN ('constructor','prototype'))
   ELSE true END) THEN
  RAISE EXCEPTION 'catalog_publication_axes_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_axes_invalid';
 END IF;
 IF NOT public.catalog_publication_attributes_valid(product->'attributes') THEN
  RAISE EXCEPTION 'catalog_publication_attributes_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_attributes_invalid';
 END IF;
 content_problem := public.catalog_publication_content_problem(product->'content');
 IF product->'presentation'<>'null'::jsonb AND NOT public.catalog_publication_presentation_valid(product->'presentation') THEN
  content_problem := 'presentation';
 END IF;
 IF content_problem IS NOT NULL THEN
  RAISE EXCEPTION 'catalog_publication_content_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_content_invalid', COLUMN=content_problem;
 END IF;
 IF NOT public.catalog_publication_claim_valid(product->'source') THEN
  RAISE EXCEPTION 'catalog_publication_candidate_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_candidate_invalid';
 END IF;
 IF NOT public.catalog_publication_carriers_valid(jsonb_build_object('document',product->'document'),p_product) THEN
  RAISE EXCEPTION 'catalog_publication_document_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_document_invalid';
 END IF;
 -- Content has been checked by field. The document reference contains only its exact identity.
 IF NOT public.catalog_publication_carriers_valid(product-ARRAY['document','content']) THEN
  RAISE EXCEPTION 'catalog_publication_facts_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_facts_invalid';
 END IF;
 IF p_live AND octet_length(public.catalog_publication_canonical(product,1))>16777216 THEN
  RAISE EXCEPTION 'catalog_publication_manifest_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_manifest_invalid';
 END IF;
EXCEPTION WHEN check_violation OR invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range OR untranslatable_character OR statement_too_complex THEN
 IF p_live THEN
  RAISE EXCEPTION 'catalog_publication_facts_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_facts_invalid';
 END IF;
 RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_sku_projection(p_sku uuid,p_product uuid,p_code text,body jsonb,p_live boolean) RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE canonical text;
BEGIN
 IF jsonb_typeof(body) IS DISTINCT FROM 'object'
   OR NOT (body ?& ARRAY['id','productId','code','title','status','minQuantity','isAddon','sellableStandalone','sellableInSubscription',
     'netContent','grossMass','options','attributes','facts','identifiers','assetRefs','logisticsRef','memberships','source'])
   OR body - ARRAY['id','productId','code','title','status','minQuantity','isAddon','sellableStandalone','sellableInSubscription',
     'netContent','grossMass','options','attributes','facts','identifiers','assetRefs','logisticsRef','memberships','source'] - (CASE WHEN body->'schemaVersion'='3'::jsonb THEN ARRAY['schemaVersion', 'lifecycleState', 'optionDigest', 'taxClassOverride'] ELSE ARRAY[]::text[] END) <> '{}'::jsonb
   OR (body->'schemaVersion'='3'::jsonb AND (
    jsonb_typeof(body->'lifecycleState')='string'
    AND body->>'lifecycleState' IN ('draft','active','withdrawn','archived')
    AND body->>'status'=CASE WHEN body->>'lifecycleState'='withdrawn' THEN 'active' ELSE body->>'lifecycleState' END
    AND jsonb_typeof(body->'optionDigest')='string'
    AND body->>'optionDigest' ~ '^[a-f0-9]{64}$'
    AND (body->>'lifecycleState'='active' OR (body->'sellableStandalone',body->'sellableInSubscription')=('false'::jsonb,'false'::jsonb))
    AND (NOT (body ? 'taxClassOverride') OR body->'taxClassOverride'='null'::jsonb OR public.catalog_publication_text_valid(body->'taxClassOverride',120,false) IS TRUE)
   ) IS DISTINCT FROM true)
   OR body->'id' IS DISTINCT FROM to_jsonb(p_sku) OR body->'productId' IS DISTINCT FROM to_jsonb(p_product)
   OR body->'code' IS DISTINCT FROM to_jsonb(p_code) OR p_code !~ '^[A-Za-z0-9._:-]{1,160}$'
   OR body->>'status' NOT IN ('draft','active','archived') OR body->>'status' IS NULL
   OR jsonb_typeof(body->'minQuantity') IS DISTINCT FROM 'number' OR body->>'minQuantity' !~ '^[1-9][0-9]{0,9}$'
   OR (body->>'minQuantity')::numeric>2147483647
   OR jsonb_typeof(body->'isAddon') IS DISTINCT FROM 'boolean'
   OR jsonb_typeof(body->'sellableStandalone') IS DISTINCT FROM 'boolean'
   OR jsonb_typeof(body->'sellableInSubscription') IS DISTINCT FROM 'boolean'
   OR public.catalog_publication_quantity_valid(body->'netContent') IS DISTINCT FROM true
   OR (body->'grossMass'<>'null'::jsonb AND public.catalog_publication_quantity_valid(body->'grossMass') IS DISTINCT FROM true)
   OR jsonb_typeof(body->'options') IS DISTINCT FROM 'object'
     OR jsonb_typeof(body->'identifiers') IS DISTINCT FROM 'array'
   OR jsonb_typeof(body->'assetRefs') IS DISTINCT FROM 'array'
   OR jsonb_typeof(body->'logisticsRef') NOT IN ('string','null')
   OR jsonb_typeof(body->'memberships') IS DISTINCT FROM 'array'
   OR NOT public.catalog_publication_claim_valid(body->'source') THEN
  RAISE EXCEPTION 'catalog_publication_sku_revision_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_sku_revision_invalid';
 END IF;
 IF EXISTS (SELECT 1 FROM jsonb_each(body->'options') AS option WHERE
     option.key !~ '^[a-z][a-z0-9_-]{0,63}$' OR option.key IN ('constructor','prototype')
     OR jsonb_typeof(option.value)<>'object' OR NOT (option.value ?& ARRAY['kind','value'])
     OR option.value - ARRAY['kind','value']<>'{}'::jsonb
     OR CASE option.value->>'kind'
       WHEN 'choice' THEN public.catalog_publication_text_valid(option.value->'value',120,false) IS DISTINCT FROM true
       WHEN 'boolean' THEN jsonb_typeof(option.value->'value')<>'boolean'
       WHEN 'quantity' THEN public.catalog_publication_quantity_valid(option.value->'value') IS DISTINCT FROM true
       ELSE true END)
  OR jsonb_array_length(body->'assetRefs')>32
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(body->'assetRefs') AS item WHERE
    public.catalog_publication_text_valid(item,240,true) IS DISTINCT FROM true)
  OR EXISTS (SELECT 1 FROM (SELECT entry,lag(entry->>'offerVersion') OVER (ORDER BY ordinality) AS previous_offer
     FROM jsonb_array_elements(body->'memberships') WITH ORDINALITY AS ref(entry,ordinality)) m
    WHERE jsonb_typeof(entry)<>'object' OR NOT (entry ?& ARRAY['offerVersion','admitted'])
     OR entry - ARRAY['offerVersion','admitted']<>'{}'::jsonb
     OR public.catalog_publication_text_valid(entry->'offerVersion',240,true) IS DISTINCT FROM true OR jsonb_typeof(entry->'admitted')<>'boolean'
     OR previous_offer COLLATE "C">=entry->>'offerVersion' COLLATE "C")
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(body->'identifiers') AS item
    WHERE jsonb_typeof(item)<>'object' OR NOT (item ?& ARRAY['scheme','issuer','value','packagingLevel','quantity','isPrimary','label','sourceRef'])
     OR item - ARRAY['scheme','issuer','value','packagingLevel','quantity','isPrimary','label','sourceRef']<>'{}'::jsonb
     OR public.catalog_publication_text_valid(item->'scheme',240,true) IS DISTINCT FROM true
     OR public.catalog_publication_text_valid(item->'issuer',240,true) IS DISTINCT FROM true
     OR public.catalog_publication_text_valid(item->'value',128,false) IS DISTINCT FROM true
     OR jsonb_typeof(item->'packagingLevel')<>'string' OR item->>'packagingLevel' NOT IN ('unit','case')
     OR jsonb_typeof(item->'quantity')<>'number' OR item->>'quantity' !~ '^[1-9][0-9]{0,5}$'
     OR (item->>'packagingLevel'='unit') IS DISTINCT FROM (item->>'quantity'='1')
     OR jsonb_typeof(item->'isPrimary')<>'boolean'
     OR (item->'isPrimary'='true'::jsonb AND (item->>'scheme'<>'gs1:gtin' OR item->>'packagingLevel'<>'unit'))
     OR (item->'label'<>'null'::jsonb AND public.catalog_publication_text_valid(item->'label',500,true) IS DISTINCT FROM true)
     OR (item->'sourceRef'<>'null'::jsonb AND public.catalog_publication_text_valid(item->'sourceRef',240,true) IS DISTINCT FROM true))
  OR (SELECT count(*) FROM jsonb_array_elements(body->'identifiers') AS item WHERE item->'isPrimary'='true'::jsonb)>1
  OR (body->'logisticsRef'<>'null'::jsonb AND public.catalog_publication_text_valid(body->'logisticsRef',500,true) IS DISTINCT FROM true) THEN
  RAISE EXCEPTION 'catalog_publication_sku_revision_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_sku_revision_invalid';
 END IF;
 IF jsonb_typeof(body->'facts') IS DISTINCT FROM 'object' OR NOT public.catalog_publication_carriers_valid(body) THEN
  RAISE EXCEPTION 'catalog_publication_facts_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_facts_invalid';
 END IF;
 IF public.catalog_publication_text_valid(body->'title',500,false) IS DISTINCT FROM true THEN
  RAISE EXCEPTION 'catalog_publication_sku_title_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_sku_title_invalid';
 END IF;
 IF NOT public.catalog_publication_attributes_valid(body->'attributes') THEN
  RAISE EXCEPTION 'catalog_publication_attributes_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_attributes_invalid';
 END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(body->'identifiers') item WHERE item->>'scheme'='gs1:gtin'
   AND CASE WHEN item->>'value' ~ '^([0-9]{8}|[0-9]{12,14})$' THEN
     (SELECT sum(substr(item->>'value',length(item->>'value')-position,1)::integer * CASE WHEN position%2=0 THEN 1 ELSE 3 END)
      FROM generate_series(0,length(item->>'value')-1) position) % 10 <> 0
    ELSE true END) THEN
  RAISE EXCEPTION 'catalog_publication_gtin_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_gtin_invalid';
 END IF;
 -- Exact detail places each SKU at $.items[index].facts, three levels deep.
 canonical := public.catalog_publication_canonical(body,3);
 IF octet_length(canonical)>2097152 THEN
  RAISE EXCEPTION 'catalog_publication_sku_revision_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_sku_revision_invalid';
 END IF;
 -- Core-S already runs this live variant at the deferred SKU event. Compare
 -- the final SKU, since a creation snapshot can precede the transaction's final facts.
 -- Issue admission preserves the preceding roster and advances changed SKU
 -- revisions by one. Under the writer fence, the latest revision issued at
 -- or before the head is therefore its roster reference (or no row).
 IF p_live AND body->'schemaVersion'='3'::jsonb THEN
  IF NOT EXISTS (
    SELECT 1 FROM public.catalog_publication_heads h
    JOIN public.catalog_publications p ON (p.product_id,p.id)=(h.product_id,h.publication_id)
    JOIN public.catalog_products current_product ON current_product.id=h.product_id
    JOIN public.catalog_skus current_sku ON (current_sku.product_id,current_sku.id)=(h.product_id,p_sku)
    CROSS JOIN LATERAL (
      SELECT retained.full_facts FROM public.catalog_sku_revisions retained
      JOIN public.catalog_publications issued ON (issued.product_id,issued.id)=(retained.product_id,retained.publication_id)
      WHERE retained.sku_id=p_sku AND retained.product_id=h.product_id AND issued.revision<=p.revision
      ORDER BY retained.revision DESC LIMIT 1
    ) r
    WHERE h.product_id=p_product
      AND current_product.publication_facts->'schemaVersion'='3'::jsonb
      AND r.full_facts::jsonb=current_sku.publication_facts
      AND encode(current_sku.combination_digest,'hex')=current_sku.publication_facts->>'optionDigest'
      AND current_sku.status=current_sku.publication_facts->>'status'
      AND to_jsonb(current_sku.sellable_standalone)=current_sku.publication_facts->'sellableStandalone'
      AND to_jsonb(current_sku.sellable_in_subscription)=current_sku.publication_facts->'sellableInSubscription'
  ) THEN
   RAISE EXCEPTION 'catalog_lifecycle_raw_status_fenced' USING ERRCODE='23514', CONSTRAINT='catalog_lifecycle_raw_status_fenced',
     HINT='Use a governed catalogue publication and let its recorder issue the sealed head.';
  END IF;
 END IF;
 RETURN canonical;
EXCEPTION WHEN check_violation OR invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range OR untranslatable_character OR statement_too_complex THEN
 IF p_live AND SQLERRM<>'catalog_lifecycle_raw_status_fenced' THEN
  RAISE EXCEPTION 'catalog_publication_facts_invalid' USING ERRCODE='23514', CONSTRAINT='catalog_publication_facts_invalid';
 END IF;
 RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_price_tax_class_v2(p_product jsonb,p_context jsonb,p_lock boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE class_key text; class_status text;
BEGIN
  IF p_context->>'amountBasis'='tax_exclusive' THEN
    class_key := p_product->>'taxClass';
    IF class_key IS NULL THEN
      SELECT t.definition->>'taxClass' INTO class_key FROM public.catalog_type_versions t
        WHERE t.type_key=p_product #>> '{type,key}' AND to_jsonb(t.version)=p_product #> '{type,version}';
    END IF;
    IF p_lock THEN
      -- The relation acquisition may wait. Start the row-lock statement after that wait.
      LOCK TABLE public.catalog_tax_classes IN ROW SHARE MODE;
      SELECT c.status INTO class_status FROM public.catalog_tax_classes c WHERE c.key=class_key FOR SHARE NOWAIT;
    ELSE
      SELECT c.status INTO class_status FROM public.catalog_tax_classes c WHERE c.key=class_key;
    END IF;
    IF class_status='active' THEN RETURN class_key; END IF;
  END IF;
  RETURN NULL;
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

  IF dialect=3 THEN
    IF product ? 'taxClass' AND product->>'taxClass' IS NOT NULL THEN
      PERFORM 1 FROM public.catalog_tax_classes c WHERE c.key=product->>'taxClass' AND c.status='active' FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'catalog_publication_tax_class_unavailable' USING ERRCODE='23514', CONSTRAINT='catalog_publication_tax_class_unavailable';
      END IF;
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_command->'skus') s
      WHERE s ? 'taxClassOverride' AND s->>'taxClassOverride' IS NOT NULL
    ) THEN
      PERFORM 1 FROM public.catalog_tax_classes c
        WHERE c.key IN (SELECT DISTINCT s->>'taxClassOverride' FROM jsonb_array_elements(p_command->'skus') s
          WHERE s ? 'taxClassOverride' AND s->>'taxClassOverride' IS NOT NULL)
        ORDER BY c.key FOR SHARE;
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_command->'skus') s
        LEFT JOIN public.catalog_tax_classes c ON c.key=s->>'taxClassOverride' AND c.status='active'
        WHERE s ? 'taxClassOverride' AND s->>'taxClassOverride' IS NOT NULL AND c.key IS NULL
      ) THEN
        RAISE EXCEPTION 'catalog_publication_tax_class_unavailable' USING ERRCODE='23514', CONSTRAINT='catalog_publication_tax_class_unavailable';
      END IF;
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

CREATE OR REPLACE FUNCTION public.catalog_publication_tax_assignments(p_request jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 invalid CONSTANT jsonb := jsonb_build_object('kind','refused','code','tax_invalid_input','field','/plan/skus',
  'remedy','Supply the documented published SKU selection and its selection digest, then repeat the read.');
 inconsistent CONSTANT jsonb := jsonb_build_object('kind','refused','code','catalog_tax_assignment_evidence_invalid','field','/plan/skus',
  'remedy','Have the catalogue owner reconcile the original selection and publication evidence, then repeat the read.');
 unpublished CONSTANT jsonb := jsonb_build_object('kind','refused','code','catalog_tax_assignment_unpublished','field','/plan/skus',
  'remedy','Choose published merchandise or have the catalogue owner publish the intended SKU, then request a fresh quote.');
 uuid_pattern CONSTANT text := '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
 expected jsonb;
 pairs jsonb;
 requested_ids uuid[];
 product_heads jsonb;
 selection_digest text;
 invalid_evidence boolean;
 selected jsonb;
 item record;
 retained jsonb;
 installed public.catalog_type_versions;
 type_class text;
 class_key text;
 class_status text;
 assignment_ref text;
 assignments jsonb := '[]';
 mismatched_code boolean := false;
 retired_class boolean := false;
BEGIN
 IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN RETURN invalid; END IF;
 IF p_request - ARRAY['expectedSelectionDigest','skus'] <> '{}' THEN RETURN invalid; END IF;

 expected := p_request->'expectedSelectionDigest';
 IF (expected='null' OR (jsonb_typeof(expected)='string' AND (expected #>> '{}') COLLATE "C" ~ '^[0-9a-f]{64}$')) IS DISTINCT FROM true THEN
  RETURN invalid || '{"field":"/plan/expectedSelectionDigest"}';
 END IF;

 pairs := p_request->'skus';
 IF jsonb_typeof(pairs) IS DISTINCT FROM 'array' THEN RETURN invalid; END IF;
 IF jsonb_array_length(pairs) NOT BETWEEN 1 AND 50 OR EXISTS (
  SELECT 1 FROM (
   SELECT pair, count(*) OVER (PARTITION BY pair->'skuId') AS ids, count(*) OVER (PARTITION BY pair->'sku') AS codes
   FROM jsonb_array_elements(pairs) AS rows(pair)
  ) checked WHERE (CASE WHEN jsonb_typeof(pair)='object' THEN
   pair - ARRAY['skuId','sku']='{}' AND jsonb_typeof(pair->'skuId')='string' AND pair->>'skuId' COLLATE "C" ~ uuid_pattern
   AND jsonb_typeof(pair->'sku')='string' AND pair->>'sku' COLLATE "C" ~ '^[A-Za-z0-9._:-]{1,160}$'
   AND ids=1 AND codes=1 END) IS DISTINCT FROM true
 ) THEN RETURN invalid; END IF;

 SELECT array_agg((pair->>'skuId')::uuid ORDER BY (pair->>'skuId')::uuid) INTO requested_ids
 FROM jsonb_array_elements(pairs) AS rows(pair);
 BEGIN
  WITH located AS MATERIALIZED (
   SELECT * FROM public.catalog_publication_locate_sku_products(requested_ids)
  ), manifests AS MATERIALIZED (
   SELECT h.*,public.catalog_publication_read_manifest(h.product_id,h.canonical_state,h.digest) AS body
   FROM public.catalog_publication_read_head_manifests(ARRAY(SELECT DISTINCT l.product_id FROM located l WHERE l.product_id IS NOT NULL)) h
  ), matches AS MATERIALIZED (
   SELECT l.sku_id,m.product_id,m.publication_id,m.publication_revision,r.reference,
    m.body #> '{product,type}' AS product_type,m.body #>> '{product,definitionDigest}' AS definition_digest,
    m.body->'schemaVersion'='3' AS verify_digest,m.body #> '{product,taxClass}' AS product_tax_class,s.pair->>'sku' AS requested_code
   FROM manifests m CROSS JOIN LATERAL jsonb_array_elements(m.body->'skus') AS r(reference)
   JOIN located l ON l.sku_id=(r.reference->>'skuId')::uuid
   JOIN jsonb_array_elements(pairs) AS s(pair) ON (s.pair->>'skuId')::uuid=l.sku_id
  )
  SELECT EXISTS (SELECT 1 FROM manifests WHERE body IS NULL) OR EXISTS (
    SELECT 1 FROM located l LEFT JOIN matches m USING (sku_id)
    GROUP BY l.sku_id,l.product_id,l.publication_marked
    HAVING count(m.product_id)<>CASE WHEN l.publication_marked THEN 1 ELSE 0 END
      OR bool_or(m.product_id IS DISTINCT FROM l.product_id) FILTER (WHERE m.product_id IS NOT NULL)
   ),
   (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.sku_id),'[]') FROM matches m),
   (SELECT jsonb_agg(jsonb_build_array(m.product_id,m.publication_id,m.publication_revision,m.digest) ORDER BY m.product_id)
    FROM manifests m)
  INTO invalid_evidence,selected,product_heads;
 EXCEPTION WHEN SQLSTATE 'PCA01' OR SQLSTATE 'PCA03' THEN
  IF (SQLSTATE,SQLERRM) IN (('PCA01','catalog_publication_head_manifest_missing'),
   ('PCA03','catalog_publication_selected_evidence_invalid')) THEN RETURN inconsistent; END IF;
  RAISE;
 END;
 IF invalid_evidence THEN RETURN inconsistent; END IF;
 IF selected='[]' THEN RETURN unpublished; END IF;
 selection_digest := encode(sha256(convert_to(
  jsonb_build_array('catalog-tax-assignment-selection',1,requested_ids,product_heads)::text,'UTF8')),'hex');
 IF expected<>'null' AND expected IS DISTINCT FROM to_jsonb(selection_digest) THEN
  RETURN jsonb_build_object('kind','refused','code','catalog_tax_assignment_head_changed','field','/plan/expectedSelectionDigest',
   'remedy','Read the published selection again and request a fresh quote.');
 END IF;

 FOR item IN SELECT * FROM jsonb_to_recordset(selected) AS rows(
  sku_id uuid, product_id uuid, publication_id uuid, publication_revision integer, reference jsonb, requested_code text,
  product_type jsonb, definition_digest text, verify_digest boolean, product_tax_class jsonb
 ) ORDER BY sku_id LOOP
  retained := public.catalog_publication_read_sku_revision(item.product_id,item.reference);
  IF retained IS NULL OR jsonb_typeof(item.product_type) IS DISTINCT FROM 'object' THEN RETURN inconsistent; END IF;
  IF (item.product_type - ARRAY['key','version']='{}'
   AND jsonb_typeof(item.product_type->'key')='string' AND length(item.product_type->>'key')<=120
   AND item.product_type->>'key' COLLATE "C" ~ '^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$'
   AND jsonb_typeof(item.product_type->'version')='number'
   AND item.product_type->>'version' COLLATE "C" ~ '^[1-9][0-9]{0,9}$'
   AND pg_input_is_valid(item.product_type->>'version','integer')) IS DISTINCT FROM true THEN RETURN inconsistent; END IF;

  SELECT * INTO installed FROM public.catalog_type_versions t
   WHERE t.type_key=item.product_type->>'key' AND t.version=(item.product_type->>'version')::integer;
  IF NOT FOUND OR (item.verify_digest AND item.definition_digest IS DISTINCT FROM installed.definition_digest) THEN
   RETURN inconsistent;
  END IF;

  IF item.product_tax_class IS NOT NULL AND item.product_tax_class IS DISTINCT FROM 'null'::jsonb
   AND public.catalog_publication_text_valid(item.product_tax_class,120,false) IS DISTINCT FROM true THEN
   RETURN inconsistent;
  END IF;
  IF (retained ? 'taxClassOverride') AND retained->'taxClassOverride' IS DISTINCT FROM 'null'::jsonb
   AND public.catalog_publication_text_valid(retained->'taxClassOverride',120,false) IS DISTINCT FROM true THEN
   RETURN inconsistent;
  END IF;
  type_class := NULL;
  IF installed.definition ? 'taxClass' THEN
   IF public.catalog_publication_text_valid(installed.definition->'taxClass',120,false) IS DISTINCT FROM true THEN
    RETURN inconsistent;
   END IF;
   type_class := installed.definition->>'taxClass';
  END IF;
  class_key := coalesce(retained->>'taxClassOverride', item.product_tax_class #>> '{}', type_class);
  assignment_ref := NULL;
  IF class_key IS NOT NULL THEN
   SELECT status INTO class_status FROM public.catalog_tax_classes c WHERE c.key=class_key;
   IF NOT FOUND THEN RETURN inconsistent; END IF;
   retired_class := retired_class OR class_status='retired';
   assignment_ref := format('catalog-assignment:%s:%s:%s:%s',
    selection_digest,item.publication_id,item.publication_revision,item.reference->>'revisionId');
  END IF;

  mismatched_code := mismatched_code OR item.requested_code IS DISTINCT FROM retained->>'code';
  assignments := assignments || jsonb_build_object('skuId',item.reference->'skuId','sku',retained->'code',
   'classState',CASE WHEN class_key IS NULL THEN 'none' ELSE 'assigned' END,'taxClassKey',class_key,'assignmentRef',assignment_ref);
 END LOOP;

 IF mismatched_code THEN RETURN invalid; END IF;
 IF jsonb_array_length(assignments)<jsonb_array_length(pairs) THEN RETURN unpublished; END IF;
 IF retired_class THEN
  RETURN jsonb_build_object('kind','refused','code','tax_class_missing','field','/plan/skus',
   'remedy','Choose published merchandise whose product type declares an active tax class, or have the catalogue owner publish replacement merchandise with such a type, then request a fresh quote.');
 END IF;
 RETURN jsonb_build_object('kind','published','revision',selection_digest,'assignments',assignments);
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_publication_readiness_snapshot(p_codes text[],p_expected text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE authority jsonb := public.catalog_publication_read_head(); failed jsonb; subjects jsonb; prices jsonb := '[]'; items jsonb; price_context jsonb;
 invalid CONSTANT jsonb := '{"kind":"refusal","reason":"inconsistent_evidence"}';
BEGIN
 IF authority->>'kind'='refusal' THEN RETURN authority; END IF;
 IF authority->>'kind'='legacy' THEN RETURN '{"kind":"refusal","reason":"legacy"}'; END IF;
 IF authority->>'headDigest' IS DISTINCT FROM p_expected THEN RETURN '{"kind":"refusal","reason":"head_moved"}'; END IF;
 -- The head reader authenticated every current manifest in this snapshot. A code is absent only when every
 -- sealed revision is certified and neither a sealed claim nor a governed live SKU has that exact code.
 WITH requested AS MATERIALIZED (
  SELECT code,position FROM unnest(p_codes) WITH ORDINALITY AS input(code,position)
 ), roster AS MATERIALIZED (
  SELECT h.product_id,(r->>'skuId')::uuid AS sku_id,public.catalog_publication_read_sku_revision(h.product_id,r)->>'code' AS code
  FROM public.catalog_publication_heads h JOIN public.catalog_publications p ON (p.product_id,p.id)=(h.product_id,h.publication_id)
  CROSS JOIN LATERAL jsonb_array_elements(p.canonical_state::jsonb->'skus') r
 ), claims AS MATERIALIZED (
  SELECT q.position,q.code,ro.product_id,ro.sku_id,count(ro.sku_id) OVER (PARTITION BY q.position) AS copies
  FROM requested q LEFT JOIN roster ro ON ro.code COLLATE "C"=q.code COLLATE "C"
 ), selected AS MATERIALIZED (
  SELECT c.*,CASE WHEN c.sku_id IS NOT NULL THEN public.catalog_publication_selected_evidence(c.product_id,c.sku_id) END AS e FROM claims c
 )
 SELECT CASE WHEN EXISTS (SELECT 1 FROM roster WHERE code IS NULL) OR EXISTS (SELECT 1 FROM claims WHERE copies>1)
   OR EXISTS (SELECT 1 FROM requested q JOIN public.catalog_skus s ON s.sku COLLATE "C"=q.code COLLATE "C"
    JOIN public.catalog_publication_heads h ON h.product_id=s.product_id
    WHERE NOT EXISTS (SELECT 1 FROM claims c WHERE (c.position,c.product_id,c.sku_id)=(q.position,s.product_id,s.id)))
  THEN invalid ELSE (SELECT coalesce(e,invalid)
   FROM selected WHERE sku_id IS NOT NULL AND e->>'kind' IS DISTINCT FROM 'evidence'
   ORDER BY position LIMIT 1) END,
  (SELECT jsonb_agg(jsonb_build_object('skuCode',code,'productId',product_id,'skuId',sku_id,'evidence',e-'kind') ORDER BY position) FROM selected)
 INTO failed,subjects;
 IF failed IS NOT NULL THEN RETURN failed; END IF;
 -- Use the same full product and SKU roster comparison as the current-publication reader.
 BEGIN
  IF EXISTS (
   WITH selected_manifests AS MATERIALIZED (
    SELECT h.product_id,p.canonical_state::jsonb AS body
    FROM (SELECT DISTINCT (s->>'productId')::uuid AS id FROM jsonb_array_elements(subjects) s WHERE s->>'skuId' IS NOT NULL) selected_product
    JOIN public.catalog_publication_heads h ON h.product_id=selected_product.id
    JOIN public.catalog_publications p ON (p.product_id,p.id,p.revision)=(h.product_id,h.publication_id,h.revision)
   )
   SELECT 1 FROM selected_manifests m
   WHERE public.catalog_publication_live_matches(m.product_id,m.body->'product',m.body->'skus') IS DISTINCT FROM true
  ) THEN RETURN invalid || '{"detail":"catalog_publication_live_drift"}'::jsonb; END IF;
 EXCEPTION WHEN invalid_text_representation OR invalid_parameter_value OR numeric_value_out_of_range THEN
  RETURN invalid;
 END;
 -- An all-absent batch reads no settlement or price rows.
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(subjects) s WHERE jsonb_typeof(s->'skuId')='string') THEN
  prices := public.catalog_publication_price_reasons(ARRAY(SELECT (s->>'skuId')::uuid FROM jsonb_array_elements(subjects) s
   WHERE jsonb_typeof(s->'skuId')='string'),p_at);
  IF prices ? 'priceContext' THEN
   price_context := prices->'priceContext';
   prices := prices->'items';
  ELSIF jsonb_typeof(prices) IS DISTINCT FROM 'array' THEN RETURN prices; END IF;
 END IF;
 SELECT CASE WHEN bool_and(jsonb_typeof(s->'skuId')<>'string' OR price.copies=1) THEN jsonb_agg(jsonb_build_object(
   'skuCode',s->'skuCode','evidence',s->'evidence','priceReasons',coalesce(price.reasons,'[]'::jsonb),'primaryPresent',
   CASE WHEN jsonb_typeof(s->'skuId')='string' THEN EXISTS (SELECT 1 FROM public.catalog_skus k WHERE k.product_id=(s->>'productId')::uuid
    AND k.id::text=s #>> '{evidence,product,primarySkuId}' AND k.status<>'archived'
    AND (s #> '{evidence,product,schemaVersion}' IS DISTINCT FROM '3'::jsonb OR (
      k.publication_facts->>'lifecycleState'='active'
      AND (k.sellable_standalone OR k.sellable_in_subscription)))) END)
   || CASE WHEN price_context IS NOT NULL AND jsonb_typeof(s->'skuId')='string' THEN
    jsonb_build_object('taxClassKey',(SELECT c.key FROM public.catalog_type_versions t
     JOIN public.catalog_tax_classes c ON c.key=coalesce(
      CASE WHEN public.catalog_publication_text_valid(s #> '{evidence,sku,taxClassOverride}',120,false) THEN s #>> '{evidence,sku,taxClassOverride}' END,
      CASE WHEN public.catalog_publication_text_valid(s #> '{evidence,product,taxClass}',120,false) THEN s #>> '{evidence,product,taxClass}' END,
      CASE WHEN public.catalog_publication_text_valid(t.definition->'taxClass',120,false) THEN t.definition->>'taxClass' END
     ) AND c.status='active'
     WHERE t.type_key=s #>> '{evidence,product,type,key}' AND t.version=(s #>> '{evidence,product,type,version}')::integer))
   ELSE '{}'::jsonb END ORDER BY x.position) END INTO items
 FROM jsonb_array_elements(subjects) WITH ORDINALITY AS x(s,position)
 LEFT JOIN LATERAL (SELECT count(*) AS copies,(array_agg(r->'reasons'))[1] AS reasons
  FROM jsonb_array_elements(prices) r WHERE r->'skuId'=s->'skuId') price ON true;
 IF items IS NULL THEN RETURN invalid; END IF;
 RETURN jsonb_build_object('kind','batch','value',jsonb_build_object('protocol','governed','headDigest',authority->'headDigest','items',items)
  || CASE WHEN price_context IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('priceContext',price_context) END);
END;
$$;
