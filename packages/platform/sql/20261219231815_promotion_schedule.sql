-- Keep one promotion identity and all prior claims. Only the approved native
-- writer can establish the ordinary-pricing exception outside a managed window.
CREATE TABLE public.commerce_promotion_schedule_receipts (
  review_key text PRIMARY KEY,
  promotion_id text NOT NULL REFERENCES public.commerce_promotion_definitions(promotion_id),
  revision integer NOT NULL,
  actor_id uuid NOT NULL,
  request jsonb NOT NULL,
  response jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (promotion_id,revision)
);
ALTER TABLE public.commerce_promotion_schedule_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.commerce_promotion_schedule_receipts FROM PUBLIC;

CREATE FUNCTION public.commerce_promotion_schedule_managed(text,integer,jsonb,boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- No history returns NULL. Once managed, only the latest receipt can match.
  SELECT (r.revision=$2 AND r.response->'definition'=$3 AND r.response->'active'=to_jsonb($4)) IS TRUE
    FROM public.commerce_promotion_schedule_receipts r
    WHERE r.promotion_id=$1 ORDER BY r.revision DESC LIMIT 1
$$;

-- Scope comes from the approved definition even if the current row has
-- lost every acquisition field. Coupons and unmanaged IDs return NULL.
CREATE FUNCTION public.commerce_promotion_schedule_introduction_region(text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN r.response #> '{definition,applies_to_payload}' ? 'acquisitionTerms'
    THEN r.response #>> '{definition,region_availability,0}' END
    FROM public.commerce_promotion_schedule_receipts r
    WHERE r.promotion_id=$1 ORDER BY r.revision DESC LIMIT 1
$$;

-- No key means preview. No price digest means receipt lookup only. The caller
-- obtains price evidence under its transaction locks before a fresh apply.
CREATE FUNCTION public.commerce_promotion_schedule(p_input jsonb,p_price_digest text,p_review_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor uuid := public.catalog_price_setup_require_human_admin();
  target text := p_input->>'promotionId';
  enabled boolean := p_input->>'action'='schedule';
  utc_pattern CONSTANT text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$';
  coupon jsonb := p_input->'coupon';
  prior public.commerce_promotion_definitions%ROWTYPE;
  saved public.commerce_promotion_schedule_receipts%ROWTYPE;
  next_revision integer;
  candidate jsonb;
  terms jsonb;
  review_key text;
  result jsonb;
BEGIN
  IF p_review_key IS NOT NULL THEN
    IF p_review_key !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'promotion_schedule_invalid'; END IF;
    -- Serialize only actual writes, including creation of the first code.
    -- Checkout already takes a conflicting SHARE lock for admission.
    IF p_price_digest IS NOT NULL THEN
      LOCK TABLE public.commerce_promotion_definitions IN SHARE ROW EXCLUSIVE MODE;
    END IF;
    SELECT * INTO saved FROM public.commerce_promotion_schedule_receipts r WHERE r.review_key=p_review_key;
    IF FOUND THEN
      IF saved.actor_id<>actor OR saved.request IS DISTINCT FROM p_input THEN
        RAISE EXCEPTION 'promotion_schedule_conflict';
      END IF;
      RETURN saved.response;
    END IF;
    IF p_price_digest IS NULL THEN RETURN NULL; END IF;
  END IF;

  IF (p_price_digest ~ '^[0-9a-f]{64}$' AND target ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'
    AND jsonb_typeof(p_input->'promotionId')='string' AND p_input->>'action' IN ('schedule','withdraw')
    AND p_input - ARRAY['action','promotionId','validFrom','validTo','coupon']='{}'::jsonb) IS NOT TRUE THEN
    RAISE EXCEPTION 'promotion_schedule_invalid';
  END IF;
  IF enabled THEN
    -- Check the stored strings before PostgreSQL can normalize 24:00 or a leap second.
    IF (p_input->>'validFrom' ~ utc_pattern AND p_input->>'validTo' ~ utc_pattern) IS NOT TRUE THEN
      RAISE EXCEPTION 'promotion_schedule_invalid_window';
    END IF;
    IF ((p_input->>'validFrom')::timestamptz < (p_input->>'validTo')::timestamptz
      AND (p_input->>'validTo')::timestamptz > clock_timestamp()) IS NOT TRUE THEN
      RAISE EXCEPTION 'promotion_schedule_invalid_window';
    END IF;
  ELSIF p_input ?| ARRAY['validFrom','validTo','coupon'] THEN
    RAISE EXCEPTION 'promotion_schedule_invalid';
  END IF;

  SELECT * INTO prior FROM public.commerce_promotion_definitions d WHERE d.promotion_id=target;
  next_revision := coalesce(prior.revision,0)+1;
  IF NOT enabled AND prior.active IS NOT TRUE THEN RAISE EXCEPTION 'promotion_schedule_inactive'; END IF;
  IF coupon IS NOT NULL OR prior.definition->>'trigger_type'='coupon_code' THEN
    IF prior.promotion_id IS NOT NULL AND (prior.definition->>'trigger_type'<>'coupon_code'
      OR public.commerce_promotion_schedule_managed(target,prior.revision,prior.definition,prior.active) IS NOT TRUE) THEN
      RAISE EXCEPTION 'promotion_schedule_unsupported';
    END IF;
    IF enabled THEN
      IF (jsonb_typeof(coupon)='object' AND coupon-ARRAY['code','region','discountBps','limit']='{}'::jsonb
        AND jsonb_typeof(coupon->'code')='string' AND coupon->>'code' ~ '^[A-Z0-9_-]{1,64}$'
        AND coupon->>'region' ~ '^[A-Z]{2}$'
        AND jsonb_typeof(coupon->'discountBps')='number' AND coupon->>'discountBps' ~ '^[1-9][0-9]?00$'
        AND jsonb_typeof(coupon->'limit')='number' AND coupon->>'limit' ~ '^[1-9][0-9]{0,8}$'
        AND (prior.promotion_id IS NULL OR (prior.definition->>'code'=coupon->>'code'
          AND prior.definition->'region_availability'=jsonb_build_array(coupon->>'region')))) IS NOT TRUE THEN
        RAISE EXCEPTION 'promotion_schedule_invalid_coupon';
      END IF;
      IF EXISTS (SELECT 1 FROM public.commerce_promotion_definitions d WHERE d.promotion_id<>target
        AND upper(btrim(d.definition->>'code'))=coupon->>'code') THEN
        RAISE EXCEPTION 'promotion_schedule_duplicate_code';
      END IF;
      candidate := jsonb_build_object('id',target,'name',coupon->>'code','trigger_type','coupon_code','code',coupon->>'code',
        'discount_type','percentage','discount_value',(coupon->>'discountBps')::integer/100,'applies_to_kind','order_total',
        'applies_to_payload','{"cart_mode":"one_time"}'::jsonb,'stacking_rule','exclusive','eligibility','{}'::jsonb,
        'region_availability',jsonb_build_array(coupon->>'region'),'promotion_engine_version','promotion-engine.v1',
        'benefit_lane','product','benefit_kind','percentage','benefit_value_bps',coupon->'discountBps',
        'benefit_value_minor',NULL,'v2_mirror_of',NULL,'redemption_limit_global',coupon->'limit','redemption_limit_per_customer',NULL);
    ELSE
      candidate := prior.definition;
    END IF;
  ELSE
    PERFORM public.catalog_price_setup_assert_promotion(prior.definition,target);
    terms := public.catalog_price_setup_acquisition_metadata(prior.definition->'applies_to_payload');
    IF (prior.definition @> '{"trigger_type":"automatic","code":null,"applies_to_kind":"order_total",
        "discount_type":"percentage","stacking_rule":"exclusive","promotion_engine_version":"promotion-engine.v2",
        "v2_mirror_of":null,"benefit_lane":"product","benefit_kind":"target_percentage",
        "redemption_limit_global":null,"redemption_limit_per_customer":1}'::jsonb
      AND prior.definition->'eligibility'='{"first_subscription_purchase":true}'::jsonb
      AND (prior.definition->'applies_to_payload')-'acquisitionTerms'='{"cart_mode":"subscription"}'::jsonb
      AND terms IS NOT NULL AND prior.definition->'benefit_value_minor'='null'::jsonb
      AND jsonb_array_length(prior.definition->'region_availability')=1
      AND prior.definition#>>'{region_availability,0}' ~ '^[A-Z]{2}$'
      AND prior.definition->>'benefit_value_bps' ~ '^[1-9][0-9]{0,3}$'
      AND (prior.definition->>'discount_value')::numeric*100=(prior.definition->>'benefit_value_bps')::integer
      -- Only the original active seed can lack a receipt. Once scheduled,
      -- even an active row must still match its latest approved definition.
      AND ((prior.active AND prior.definition->>'status'='active'
          AND NOT EXISTS (SELECT 1 FROM public.commerce_promotion_schedule_receipts r WHERE r.promotion_id=target))
        OR public.commerce_promotion_schedule_managed(target,prior.revision,prior.definition,prior.active) IS TRUE)) IS NOT TRUE
      OR EXISTS (SELECT 1 FROM public.commerce_promotion_definitions d WHERE d.promotion_id<>target
        AND (public.commerce_promotion_schedule_introduction_region(d.promotion_id) IS NOT NULL
          OR d.definition->'eligibility' @> '{"first_subscription_purchase":true}'::jsonb
          OR d.definition->'applies_to_payload' ? 'acquisitionTerms')) THEN
      RAISE EXCEPTION 'promotion_schedule_unsupported';
    END IF;
    candidate := jsonb_set(prior.definition,'{applies_to_payload,acquisitionTerms,revision}',to_jsonb('window-v'||next_revision));
  END IF;
  IF enabled THEN
    candidate := candidate || jsonb_build_object('status','active','valid_from',p_input->>'validFrom','valid_to',p_input->>'validTo');
  ELSE
    candidate := candidate || '{"status":"paused"}'::jsonb;
  END IF;

  review_key := encode(sha256(convert_to(jsonb_build_array(actor,p_input,p_price_digest,prior.revision,
    prior.definition_fingerprint,prior.active,candidate)::text,'UTF8')),'hex');
  result := jsonb_build_object('reviewKey',review_key,'revision',next_revision,'definition',candidate,'active',enabled);
  IF p_review_key IS NULL THEN RETURN result; END IF;
  IF p_review_key<>review_key THEN RAISE EXCEPTION 'promotion_schedule_stale'; END IF;
  INSERT INTO public.commerce_promotion_definitions(promotion_id,revision,definition,active)
    VALUES(target,next_revision,candidate,enabled)
    ON CONFLICT (promotion_id) DO UPDATE SET revision=excluded.revision,definition=excluded.definition,
      active=excluded.active,updated_at=clock_timestamp();
  INSERT INTO public.commerce_promotion_schedule_receipts(review_key,promotion_id,revision,actor_id,request,response)
    VALUES(review_key,target,next_revision,actor,p_input,result);
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_promotion_schedule_introduction_region(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule_introduction_region(text) FROM anon;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule_introduction_region(text) FROM authenticated;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule(jsonb,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule_managed(text,integer,jsonb,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule(jsonb,text,text),
  public.commerce_promotion_schedule_managed(text,integer,jsonb,boolean) FROM anon;
REVOKE ALL ON FUNCTION public.commerce_promotion_schedule_managed(text,integer,jsonb,boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_promotion_schedule(jsonb,text,text) TO authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_promotion_schedule(jsonb,text,text) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_promotion_schedule_managed(text,integer,jsonb,boolean),
    public.commerce_promotion_schedule_introduction_region(text) TO service_role';
END IF; END; $$;
