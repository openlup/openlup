-- Expand the managed pause vocabulary and keep timed work attached to its current window.
-- The wider check admits every row accepted by its predecessor.
SET lock_timeout = '2s';
ALTER TABLE public.subscription_pause_windows
  DROP CONSTRAINT subscription_pause_windows_pause_preset_check,
  ADD CONSTRAINT subscription_pause_windows_pause_preset_check
    CHECK (pause_preset IN ('2_weeks', '1_month', '2_months', 'indefinite')) NOT VALID;
RESET lock_timeout;

CREATE FUNCTION private.customer_pause_duration(preset text)
RETURNS interval
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT CASE preset
    WHEN '2_weeks' THEN interval '14 days'
    WHEN '1_month' THEN interval '1 month'
    WHEN '2_months' THEN interval '61 days'
  END;
$$;

REVOKE ALL ON FUNCTION private.customer_pause_duration(text) FROM PUBLIC, anon, authenticated;

-- An open window with NULL event_id and a pause event at or after its start
-- (using created_at to break ties) is unsupported data and is treated as not current.
CREATE FUNCTION private.customer_pause_window_is_current(candidate public.subscription_pause_windows)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $$
  SELECT candidate.resumed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_pause_windows newer
      WHERE newer.subscription_id = candidate.subscription_id
        AND newer.id <> candidate.id
        AND (newer.starts_at, newer.created_at) >= (candidate.starts_at, candidate.created_at)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_events transition
      WHERE transition.subscription_id = candidate.subscription_id
        AND (transition.occurred_at, transition.created_at) >= (candidate.starts_at, candidate.created_at)
        AND transition.id IS DISTINCT FROM candidate.event_id
        AND transition.event_type IN (
          'subscription.customer_self_service.pause',
          'subscription.customer_self_service.cancel',
          'subscription.customer_self_service.reactivate',
          'subscription.customer_self_service.resume',
          'subscription.system.auto_resume',
          'subscription.paused'
        )
    );
$$;

REVOKE ALL ON FUNCTION private.customer_pause_window_is_current(public.subscription_pause_windows)
  FROM PUBLIC, anon, authenticated;

CREATE FUNCTION private.customer_set_pause_resume_date(
  auth_user uuid, request_key text, target_subscription uuid, request_payload jsonb, requested_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
DECLARE
  target public.subscriptions%ROWTYPE;
  pause_window public.subscription_pause_windows%ROWTYPE;
  receipt public.subscription_events%ROWTYPE;
  action_name constant text := 'set_pause_resume_date';
  receipt_type constant text := 'subscription.customer_self_service.set_pause_resume_date';
  edit_mode text := request_payload->>'mode';
  preset text := request_payload->>'pausePreset';
  duration interval := private.customer_pause_duration(preset);
BEGIN
  IF request_key IS NULL OR char_length(btrim(request_key)) < 8 THEN
    RAISE EXCEPTION 'customer_self_service_invalid_idempotency_key';
  END IF;

  SELECT s.* INTO target
  FROM public.subscriptions s JOIN public.clients c ON c.id = s.client_id
  WHERE s.id = target_subscription AND c.auth_user_id = auth_user
  FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_self_service_forbidden';
  END IF;

  SELECT * INTO receipt FROM public.subscription_events WHERE idempotency_key = request_key;
  IF FOUND THEN
    IF receipt.subscription_id IS DISTINCT FROM target_subscription
       OR receipt.event_type IS DISTINCT FROM receipt_type
       OR receipt.payload->'payload' IS DISTINCT FROM request_payload THEN
      RAISE EXCEPTION 'customer_self_service_conflict';
    END IF;
    RETURN public.customer_self_service_subscription_action_response(target, action_name, 'replayed', receipt.id);
  END IF;

  IF requested_at IS NULL OR edit_mode IS NULL OR edit_mode NOT IN ('set', 'extend') THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_mode';
  END IF;
  IF (edit_mode = 'set' AND duration IS NULL) OR (edit_mode = 'extend' AND request_payload ? 'pausePreset') THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_preset';
  END IF;
  IF target.status <> 'paused' THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_status';
  END IF;

  SELECT * INTO pause_window FROM public.subscription_pause_windows
  WHERE subscription_id = target_subscription AND resumed_at IS NULL
  ORDER BY starts_at DESC, created_at DESC LIMIT 1
  FOR UPDATE;
  IF NOT FOUND OR pause_window.starts_at > requested_at THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_window';
  END IF;

  IF edit_mode = 'set' THEN
    IF pause_window.pause_preset <> 'indefinite' OR pause_window.ends_at IS NOT NULL THEN
      RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_requires_indefinite';
    END IF;
    pause_window.pause_preset := preset;
    pause_window.ends_at := requested_at + duration;
  ELSE
    IF private.customer_pause_duration(pause_window.pause_preset) IS NULL OR pause_window.ends_at IS NULL THEN
      RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_requires_dated';
    END IF;
    pause_window.ends_at := greatest(pause_window.ends_at, requested_at) + interval '14 days';
  END IF;

  IF NOT private.customer_pause_window_is_current(pause_window) THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_resume_window';
  END IF;

  UPDATE public.subscription_pause_windows w
  SET pause_preset = pause_window.pause_preset, ends_at = pause_window.ends_at, updated_at = requested_at
  WHERE w.id = pause_window.id;

  INSERT INTO public.subscription_events (subscription_id, event_type, idempotency_key, payload, occurred_at)
  VALUES (target_subscription, receipt_type, request_key, jsonb_build_object(
    'action', action_name, 'payload', request_payload, 'pauseWindowId', pause_window.id,
    'pausePreset', pause_window.pause_preset, 'resumeAt', pause_window.ends_at
  ), requested_at)
  RETURNING * INTO receipt;

  RETURN public.customer_self_service_subscription_action_response(target, action_name, 'applied', receipt.id);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'customer_self_service_conflict';
END;
$$;

REVOKE ALL ON FUNCTION private.customer_set_pause_resume_date(uuid, text, uuid, jsonb, timestamptz)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_action_before_address_ownership(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$
DECLARE
  v_client_id uuid; v_event_id uuid; v_next_cycle_at timestamptz; v_edit_cutoff timestamptz;
  v_variant_id uuid; v_from_variant_id uuid; v_to_variant_id uuid; v_new_line_id uuid; v_price_line_id uuid;
  v_qty integer; v_unit_price integer; v_plan_days integer; v_current_recipe_total integer; v_desired_total integer;
  v_rs_ord bigint; v_rs_variant uuid; v_rs_qty integer; v_pause_ends_at timestamptz;
  v_shipping_address_id uuid; v_address_kind text;
  v_portion_mode text; v_portion_factor numeric;
  v_quote_preview_id uuid;
  v_subscription public.subscriptions%ROWTYPE;
  v_existing_event public.subscription_events%ROWTYPE;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_reason text := NULLIF(v_payload->>'reason', '');
  v_repriced jsonb := v_payload->'repricedLines';
  v_recipe_lines jsonb := v_payload->'recipeLines';
  v_core_lines jsonb := v_payload->'coreLines';
  v_selected_core_lines jsonb;
  v_addon_lines jsonb := COALESCE(v_payload->'addonLines', '[]'::jsonb);
  v_composition_constraint jsonb := v_payload->'compositionConstraint';
  v_quote_line jsonb;
  v_rl_elem jsonb;
  v_rs_elem jsonb;
  v_pause_preset text := COALESCE(NULLIF(v_payload->>'pausePreset', ''), 'indefinite');
  v_rewrite_addon_lines boolean := false;
BEGIN
  IF p_idempotency_key IS NULL OR char_length(trim(p_idempotency_key)) < 8 THEN
    RAISE EXCEPTION 'customer_self_service_invalid_idempotency_key';
  END IF;

  SELECT id INTO v_client_id FROM public.clients WHERE auth_user_id = p_auth_user_id;
  IF v_client_id IS NULL THEN RAISE EXCEPTION 'customer_self_service_not_found'; END IF;

  SELECT * INTO v_subscription FROM public.subscriptions
   WHERE id = p_subscription_id AND client_id = v_client_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer_self_service_forbidden'; END IF;

  SELECT * INTO v_existing_event FROM public.subscription_events
   WHERE subscription_id = p_subscription_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_event.event_type = 'subscription.customer_self_service.set_pause_resume_date' THEN
      RAISE EXCEPTION 'customer_self_service_conflict';
    END IF;
    RETURN public.customer_self_service_subscription_action_response(v_subscription, p_action, 'replayed', v_existing_event.id);
  END IF;

  IF p_action <> 'change_shipping_address'
    AND EXISTS (SELECT 1 FROM public.subscription_dunning_cases WHERE subscription_id = p_subscription_id AND status = 'open')
  THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  IF v_subscription.payment_method_ref IS NULL
    AND p_action IN ('slide_next_cycle','skip_next_cycle','order_now','swap_recipe','add_addon',
                     'remove_addon','update_addon_quantity','update_recipe_mix','update_plan_length',
                     'set_portion_mode','update_package_template','update_bundle','resize_bundle','reactivate')
  THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  IF p_action IN ('order_now', 'reactivate')
    AND COALESCE(v_payload->'confirmedChargeTiming', 'false'::jsonb) <> 'true'::jsonb
  THEN
    RAISE EXCEPTION 'customer_self_service_charge_timing_not_confirmed';
  END IF;

  IF p_action = 'change_shipping_address' THEN
    v_shipping_address_id := NULLIF(v_payload->>'shippingAddressId', '')::uuid;
    IF v_subscription.status NOT IN ('active', 'paused') OR v_shipping_address_id IS NULL THEN
      RAISE EXCEPTION 'customer_self_service_invalid_address';
    END IF;
    SELECT kind INTO v_address_kind
      FROM public.addresses
     WHERE id = v_shipping_address_id
       AND client_id = v_client_id;
    IF v_address_kind NOT IN ('shipping', 'both') THEN
      RAISE EXCEPTION 'customer_self_service_invalid_address';
    END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    UPDATE public.subscriptions
       SET shipping_address_id = v_shipping_address_id,
           updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
  ELSIF p_action = 'slide_next_cycle' THEN
    v_next_cycle_at := (v_payload->>'newNextCycleAt')::timestamptz;
    IF v_subscription.status <> 'active' OR v_next_cycle_at IS NULL
       OR v_next_cycle_at < p_requested_at + interval '3 days' OR v_next_cycle_at > p_requested_at + interval '60 days' THEN
      RAISE EXCEPTION 'customer_self_service_invalid_slide';
    END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    UPDATE public.subscriptions SET next_cycle_at = v_next_cycle_at, updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSIF p_action = 'skip_next_cycle' THEN
    IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL THEN
      RAISE EXCEPTION 'customer_self_service_invalid_skip';
    END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    UPDATE public.subscriptions SET next_cycle_at = v_subscription.next_cycle_at + (v_subscription.cadence_days || ' days')::interval,
           updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSIF p_action = 'order_now' THEN
    IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL THEN
      RAISE EXCEPTION 'customer_self_service_invalid_order_now';
    END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    UPDATE public.subscriptions SET next_cycle_at = p_requested_at + interval '5 minutes', updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSIF p_action = 'pause' THEN
    IF v_subscription.status <> 'active' OR (v_pause_preset <> 'indefinite' AND private.customer_pause_duration(v_pause_preset) IS NULL) THEN
      RAISE EXCEPTION 'customer_self_service_invalid_transition';
    END IF;
    v_pause_ends_at := p_requested_at + private.customer_pause_duration(v_pause_preset);
    UPDATE public.subscriptions SET status = 'paused', updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, ends_at, reason, idempotency_key)
    VALUES (p_subscription_id, v_pause_preset, p_requested_at, v_pause_ends_at, v_reason, p_idempotency_key)
    ON CONFLICT (subscription_id, idempotency_key) DO NOTHING;
  ELSIF p_action = 'resume' THEN
    IF v_subscription.status <> 'paused' THEN RAISE EXCEPTION 'customer_self_service_invalid_transition'; END IF;
    v_next_cycle_at := v_subscription.next_cycle_at;
    IF v_next_cycle_at IS NOT NULL AND v_next_cycle_at <= p_requested_at THEN
      v_next_cycle_at := v_next_cycle_at + ((
        floor(extract(epoch FROM (p_requested_at - v_next_cycle_at)) / (v_subscription.cadence_days * 86400.0))::bigint + 1
      ) * v_subscription.cadence_days || ' days')::interval;
    END IF;
    UPDATE public.subscriptions SET status = 'active', next_cycle_at = v_next_cycle_at, updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    UPDATE public.subscription_pause_windows SET resumed_at = p_requested_at, updated_at = p_requested_at
     WHERE subscription_id = p_subscription_id AND resumed_at IS NULL;
  ELSIF p_action = 'cancel' THEN
    IF v_subscription.status NOT IN ('active', 'paused') THEN RAISE EXCEPTION 'customer_self_service_invalid_transition'; END IF;
    UPDATE public.subscriptions SET status = 'cancelled', ended_at = COALESCE(ended_at, p_requested_at),
           cancellation_reason = COALESCE(NULLIF(v_payload #>> '{survey,reasonCode}', ''), v_reason),
           updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSIF p_action = 'reactivate' THEN
    IF v_subscription.status <> 'cancelled' THEN RAISE EXCEPTION 'customer_self_service_invalid_transition'; END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    UPDATE public.subscriptions
       SET status = 'active',
           ended_at = NULL,
           cancellation_reason = NULL,
           next_cycle_at = p_requested_at + interval '2 days',
           template_version = template_version + 1,
           updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSE
    v_edit_cutoff := v_subscription.next_cycle_at - ((COALESCE(v_subscription.edit_window_hours, 24) || ' hours')::interval);
    IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL OR p_requested_at > v_edit_cutoff THEN
      RAISE EXCEPTION 'customer_self_service_edit_window_closed';
    END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);

    IF p_action IN ('swap_recipe', 'add_addon', 'remove_addon', 'update_addon_quantity',
                    'update_plan_length', 'update_recipe_mix', 'set_portion_mode',
                    'update_package_template', 'update_bundle', 'resize_bundle') THEN
      IF NOT (v_payload ? 'acceptedQuoteHash')
        OR COALESCE(v_payload->>'acceptedQuoteHash', '') !~ '^[a-f0-9]{64}$'
      THEN
        RAISE EXCEPTION 'customer_self_service_quote_not_accepted';
      END IF;
      IF NOT (v_payload ? 'expectedTemplateVersion')
        OR COALESCE(v_payload->>'expectedTemplateVersion', '') !~ '^[0-9]{1,9}$'
      THEN
        RAISE EXCEPTION 'customer_self_service_stale_edit';
      END IF;
      IF (v_payload->>'expectedTemplateVersion')::integer <> v_subscription.template_version THEN
        RAISE EXCEPTION 'customer_self_service_stale_edit';
      END IF;
      v_quote_preview_id := public.customer_self_service_accept_subscription_quote_preview(
        p_auth_user_id,
        p_subscription_id,
        p_action,
        v_payload->>'acceptedQuoteHash',
        (v_payload->>'expectedTemplateVersion')::integer,
        p_idempotency_key,
        p_requested_at,
        v_payload
      );
    END IF;

    v_rewrite_addon_lines := p_action = 'update_package_template'
      OR (p_action = 'update_bundle' AND v_payload ? 'addonLines');

    IF p_action IN ('update_cadence', 'update_package') THEN
      RAISE EXCEPTION 'customer_self_service_unsupported_action';
    ELSIF p_action = 'swap_recipe' THEN
      v_from_variant_id := (v_payload->>'fromVariantId')::uuid;
      v_to_variant_id := (v_payload->>'toVariantId')::uuid;
      IF EXISTS (SELECT 1 FROM public.subscription_lines WHERE subscription_id = p_subscription_id AND variant_id = v_to_variant_id) THEN
        RAISE EXCEPTION 'customer_self_service_conflict_duplicate_line';
      END IF;
      UPDATE public.subscription_lines SET variant_id = v_to_variant_id, template_version = v_subscription.template_version + 1, updated_at = p_requested_at
       WHERE subscription_id = p_subscription_id AND variant_id = v_from_variant_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'customer_self_service_not_found_line'; END IF;
      UPDATE public.subscriptions SET template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'add_addon' THEN
      v_variant_id := (v_payload->>'variantId')::uuid;
      v_qty := GREATEST(1, COALESCE((v_payload->>'qty')::integer, 1));
      INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
      VALUES (p_subscription_id, v_variant_id, v_qty, COALESCE((SELECT max(sort_order) + 1 FROM public.subscription_lines WHERE subscription_id = p_subscription_id), 1), true, v_subscription.template_version + 1)
      RETURNING id INTO v_new_line_id;
      UPDATE public.subscriptions SET template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'remove_addon' THEN
      v_variant_id := (v_payload->>'variantId')::uuid;
      DELETE FROM public.subscription_lines WHERE subscription_id = p_subscription_id AND variant_id = v_variant_id AND is_addon = true;
      IF NOT FOUND THEN RAISE EXCEPTION 'customer_self_service_not_found_addon'; END IF;
      UPDATE public.subscriptions SET template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'update_addon_quantity' THEN
      v_variant_id := (v_payload->>'variantId')::uuid;
      v_qty := (v_payload->>'qty')::integer;
      IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'customer_self_service_invalid_addon_qty'; END IF;
      UPDATE public.subscription_lines SET qty = v_qty, template_version = v_subscription.template_version + 1, updated_at = p_requested_at
       WHERE subscription_id = p_subscription_id AND variant_id = v_variant_id AND is_addon = true;
      IF NOT FOUND THEN RAISE EXCEPTION 'customer_self_service_not_found_addon'; END IF;
      UPDATE public.subscriptions SET template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'update_plan_length' THEN
      v_plan_days := (v_payload->>'planDays')::integer;
      v_selected_core_lines := v_recipe_lines;
      IF v_plan_days IS NULL OR v_plan_days <= 0 OR v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array'
         OR jsonb_array_length(v_selected_core_lines) = 0 THEN RAISE EXCEPTION 'customer_self_service_invalid_recipe_set'; END IF;
      UPDATE public.subscriptions SET cadence_days = v_plan_days,
             size_constraint = jsonb_set(COALESCE(size_constraint, '{}'::jsonb), '{value}', to_jsonb(v_plan_days)),
             template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'update_recipe_mix' THEN
      v_selected_core_lines := v_recipe_lines;
      IF v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array' OR jsonb_array_length(v_selected_core_lines) = 0 THEN
        RAISE EXCEPTION 'customer_self_service_invalid_recipe_set';
      END IF;
      SELECT COALESCE(sum(qty), 0) INTO v_current_recipe_total FROM public.subscription_lines
       WHERE subscription_id = p_subscription_id AND is_addon = false;
      SELECT COALESCE(sum((e->>'qty')::integer), 0) INTO v_desired_total FROM jsonb_array_elements(v_selected_core_lines) e;
      IF v_desired_total <> v_current_recipe_total THEN RAISE EXCEPTION 'customer_self_service_recipe_total_mismatch'; END IF;
      UPDATE public.subscriptions SET template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'set_portion_mode' THEN
      v_portion_mode := COALESCE(NULLIF(v_payload->>'portionMode', ''), '');
      IF v_portion_mode NOT IN ('full', 'topper') THEN
        RAISE EXCEPTION 'customer_self_service_invalid_portion_mode';
      END IF;
      v_selected_core_lines := v_recipe_lines;
      IF v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array' OR jsonb_array_length(v_selected_core_lines) = 0 THEN
        RAISE EXCEPTION 'customer_self_service_invalid_recipe_set';
      END IF;
      v_portion_factor := CASE v_portion_mode WHEN 'topper' THEN 0.5 ELSE 1 END;
      UPDATE public.subscriptions SET
             size_constraint = jsonb_set(
               jsonb_set(COALESCE(size_constraint, '{}'::jsonb), '{mode}', to_jsonb(v_portion_mode)),
               '{portionFactor}', to_jsonb(v_portion_factor)),
             template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'update_package_template' THEN
      v_plan_days := (v_payload->>'planDays')::integer;
      v_selected_core_lines := v_recipe_lines;
      IF v_plan_days IS NULL OR v_plan_days <= 0 OR v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array'
         OR jsonb_array_length(v_selected_core_lines) = 0 OR jsonb_typeof(v_addon_lines) <> 'array' THEN
        RAISE EXCEPTION 'customer_self_service_invalid_recipe_set';
      END IF;
      UPDATE public.subscriptions SET cadence_days = v_plan_days,
             size_constraint = jsonb_set(COALESCE(size_constraint, '{}'::jsonb), '{value}', to_jsonb(v_plan_days)),
             template_version = template_version + 1, updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'resize_bundle' THEN
      v_plan_days := NULLIF(v_payload->>'cadenceDays', '')::integer;
      v_selected_core_lines := v_core_lines;
      IF v_composition_constraint IS NULL OR jsonb_typeof(v_composition_constraint) <> 'object'
         OR v_composition_constraint ? 'version' OR v_composition_constraint ? 'data' THEN
        RAISE EXCEPTION 'customer_self_service_invalid_composition_constraint';
      END IF;
      IF v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array' OR jsonb_array_length(v_selected_core_lines) = 0 THEN
        RAISE EXCEPTION 'customer_self_service_invalid_bundle';
      END IF;
      UPDATE public.subscriptions SET
             cadence_days = COALESCE(v_plan_days, cadence_days),
             size_constraint = v_composition_constraint,
             template_version = template_version + 1,
             updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSIF p_action = 'update_bundle' THEN
      v_plan_days := NULLIF(v_payload->>'cadenceDays', '')::integer;
      v_selected_core_lines := v_core_lines;
      IF v_composition_constraint IS NULL OR jsonb_typeof(v_composition_constraint) <> 'object'
         OR v_composition_constraint ? 'version' OR v_composition_constraint ? 'data' THEN
        RAISE EXCEPTION 'customer_self_service_invalid_composition_constraint';
      END IF;
      IF v_selected_core_lines IS NULL OR jsonb_typeof(v_selected_core_lines) <> 'array' OR jsonb_array_length(v_selected_core_lines) = 0
         OR jsonb_typeof(v_addon_lines) <> 'array' THEN
        RAISE EXCEPTION 'customer_self_service_invalid_bundle';
      END IF;
      SELECT COALESCE(sum(qty), 0) INTO v_current_recipe_total FROM public.subscription_lines
       WHERE subscription_id = p_subscription_id AND is_addon = false;
      SELECT COALESCE(sum((e->>'qty')::integer), 0) INTO v_desired_total FROM jsonb_array_elements(v_selected_core_lines) e;
      IF v_desired_total <> v_current_recipe_total
         AND COALESCE(v_plan_days, v_subscription.cadence_days) = v_subscription.cadence_days THEN
        RAISE EXCEPTION 'customer_self_service_bundle_total_mismatch';
      END IF;
      UPDATE public.subscriptions SET
             cadence_days = COALESCE(v_plan_days, cadence_days),
             size_constraint = v_composition_constraint,
             template_version = template_version + 1,
             updated_at = p_requested_at
       WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    ELSE
      RAISE EXCEPTION 'customer_self_service_invalid_action';
    END IF;

    IF p_action IN ('update_plan_length', 'update_recipe_mix', 'set_portion_mode', 'update_package_template', 'update_bundle', 'resize_bundle') THEN
      DELETE FROM public.subscription_lines
       WHERE subscription_id = p_subscription_id
         AND (v_rewrite_addon_lines OR is_addon = false);
      FOR v_rs_elem, v_rs_ord IN SELECT value, ordinality FROM jsonb_array_elements(v_selected_core_lines) WITH ORDINALITY LOOP
        v_rs_variant := (v_rs_elem->>'variantId')::uuid;
        v_rs_qty := (v_rs_elem->>'qty')::integer;
        IF v_rs_qty IS NULL OR v_rs_qty <= 0 THEN
          IF p_action IN ('update_bundle', 'resize_bundle') THEN
            RAISE EXCEPTION 'customer_self_service_invalid_bundle_line';
          END IF;
          RAISE EXCEPTION 'customer_self_service_invalid_recipe_qty';
        END IF;
        v_quote_line := COALESCE(v_rs_elem->'quoteLine', '{}'::jsonb);
        INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version, line_metadata)
        VALUES (p_subscription_id, v_rs_variant, v_rs_qty, v_rs_ord::integer, false, v_subscription.template_version, jsonb_build_object('productSnapshot', jsonb_build_object('quoteLine', v_quote_line)))
        RETURNING id INTO v_price_line_id;
        v_unit_price := CASE
          WHEN (v_quote_line #>> '{unitPriceGross,amountMinor}') ~ '^[0-9]+$' THEN (v_quote_line #>> '{unitPriceGross,amountMinor}')::integer
          WHEN (v_quote_line->>'unitGrossMinor') ~ '^[0-9]+$' THEN (v_quote_line->>'unitGrossMinor')::integer
          ELSE NULL
        END;
        INSERT INTO public.subscription_price_agreements (subscription_id, subscription_line_id, variant_id, currency, unit_price_gross_minor, quote_line, template_version, source_action, idempotency_key, started_at)
        VALUES (p_subscription_id, v_price_line_id, v_rs_variant, v_subscription.currency, v_unit_price, v_quote_line, v_subscription.template_version, p_action, p_idempotency_key, p_requested_at)
        ON CONFLICT DO NOTHING;
      END LOOP;

      IF v_rewrite_addon_lines THEN
        FOR v_rs_elem, v_rs_ord IN SELECT value, ordinality FROM jsonb_array_elements(v_addon_lines) WITH ORDINALITY LOOP
          v_rs_variant := (v_rs_elem->>'variantId')::uuid;
          v_rs_qty := (v_rs_elem->>'qty')::integer;
          IF v_rs_qty IS NULL OR v_rs_qty <= 0 THEN
            IF p_action = 'update_bundle' THEN
              RAISE EXCEPTION 'customer_self_service_invalid_bundle_line';
            END IF;
            RAISE EXCEPTION 'customer_self_service_invalid_addon_qty';
          END IF;
          v_quote_line := COALESCE(v_rs_elem->'quoteLine', '{}'::jsonb);
          INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version, line_metadata)
          VALUES (p_subscription_id, v_rs_variant, v_rs_qty, jsonb_array_length(v_selected_core_lines) + v_rs_ord::integer, true, v_subscription.template_version, jsonb_build_object('productSnapshot', jsonb_build_object('quoteLine', v_quote_line)))
          RETURNING id INTO v_price_line_id;
          v_unit_price := CASE
            WHEN (v_quote_line #>> '{unitPriceGross,amountMinor}') ~ '^[0-9]+$' THEN (v_quote_line #>> '{unitPriceGross,amountMinor}')::integer
            WHEN (v_quote_line->>'unitGrossMinor') ~ '^[0-9]+$' THEN (v_quote_line->>'unitGrossMinor')::integer
            ELSE NULL
          END;
          INSERT INTO public.subscription_price_agreements (subscription_id, subscription_line_id, variant_id, currency, unit_price_gross_minor, quote_line, template_version, source_action, idempotency_key, started_at)
          VALUES (p_subscription_id, v_price_line_id, v_rs_variant, v_subscription.currency, v_unit_price, v_quote_line, v_subscription.template_version, p_action, p_idempotency_key, p_requested_at)
          ON CONFLICT DO NOTHING;
        END LOOP;
      END IF;
    END IF;

    IF v_repriced IS NOT NULL AND jsonb_typeof(v_repriced) = 'array' THEN
      FOR v_rl_elem IN SELECT * FROM jsonb_array_elements(v_repriced) LOOP
        v_price_line_id := COALESCE(NULLIF(v_rl_elem->>'lineId', '')::uuid, v_new_line_id);
        v_quote_line := COALESCE(v_rl_elem->'quoteLine', '{}'::jsonb);
        UPDATE public.subscription_lines SET line_metadata = COALESCE(line_metadata, '{}'::jsonb)
             || jsonb_build_object('productSnapshot', COALESCE(line_metadata->'productSnapshot', '{}'::jsonb)
             || jsonb_build_object('quoteLine', v_quote_line)), updated_at = p_requested_at
         WHERE subscription_id = p_subscription_id AND id = v_price_line_id;
        v_unit_price := CASE
          WHEN (v_quote_line #>> '{unitPriceGross,amountMinor}') ~ '^[0-9]+$' THEN (v_quote_line #>> '{unitPriceGross,amountMinor}')::integer
          WHEN (v_quote_line->>'unitGrossMinor') ~ '^[0-9]+$' THEN (v_quote_line->>'unitGrossMinor')::integer
          ELSE NULL
        END;
        INSERT INTO public.subscription_price_agreements (subscription_id, subscription_line_id, variant_id, currency, unit_price_gross_minor, quote_line, template_version, source_action, idempotency_key, started_at)
        SELECT p_subscription_id, sl.id, sl.variant_id, v_subscription.currency, v_unit_price,
               v_quote_line, v_subscription.template_version, p_action, p_idempotency_key, p_requested_at
          FROM public.subscription_lines sl
         WHERE sl.subscription_id = p_subscription_id AND sl.id = v_price_line_id
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
  END IF;

  INSERT INTO public.subscription_events (subscription_id, event_type, idempotency_key, payload, occurred_at)
  VALUES (p_subscription_id, CASE p_action
      WHEN 'swap_recipe' THEN 'subscription.customer_self_service.swap_recipe'
      WHEN 'update_recipe_mix' THEN 'subscription.customer_self_service.update_recipe_mix'
      WHEN 'set_portion_mode' THEN 'subscription.customer_self_service.set_portion_mode'
      ELSE 'subscription.customer_self_service.' || p_action
    END, p_idempotency_key,
    jsonb_build_object(
      'action', p_action,
      'payload', CASE
        WHEN p_action IN ('update_bundle', 'resize_bundle') THEN
          ((((((v_payload - 'repricedLines') - 'coreLines') - 'recipeLines') - 'addonLines') - 'expectedTemplateVersion') - 'acceptedQuoteHash')
        ELSE
          (((((v_payload - 'repricedLines') - 'recipeLines') - 'addonLines') - 'expectedTemplateVersion') - 'acceptedQuoteHash')
      END,
      'quotePreviewId', v_quote_preview_id,
      'reason', v_reason,
      'priceAgreementPolicy', jsonb_build_object('kind','lock_until_edit','proration','none','cycleEffect','future_unlocked_cycles_only')
    ),
    p_requested_at)
  RETURNING id INTO v_event_id;

  UPDATE public.subscription_price_agreements SET event_id = v_event_id, updated_at = p_requested_at
   WHERE subscription_id = p_subscription_id AND idempotency_key = p_idempotency_key;
  UPDATE public.subscription_pause_windows SET event_id = v_event_id, updated_at = p_requested_at
   WHERE subscription_id = p_subscription_id AND idempotency_key = p_idempotency_key;

  RETURN jsonb_build_object(
    'contractVersion', 'customer.self_service.v1',
    'subscriptionAction', jsonb_build_object(
      'subscriptionId', p_subscription_id, 'action', p_action, 'status', 'applied',
      'subscriptionStatus', v_subscription.status, 'nextCycleAt', v_subscription.next_cycle_at,
      'templateVersion', v_subscription.template_version, 'eventId', v_event_id
    )
  );
END;
$_$;

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_subscription_action(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_anchor_before timestamptz;
  v_response jsonb;
BEGIN
  IF p_action = 'set_pause_resume_date' THEN
    RETURN private.customer_set_pause_resume_date(
      p_auth_user_id, p_idempotency_key, p_subscription_id, COALESCE(p_payload, '{}'::jsonb), p_requested_at
    );
  END IF;

  -- Date-edit receipts share the global key namespace with existing actions.
  IF EXISTS (
    SELECT 1 FROM public.subscription_events
    WHERE idempotency_key = p_idempotency_key
      AND event_type = 'subscription.customer_self_service.set_pause_resume_date'
  ) AND EXISTS (
    SELECT 1 FROM public.subscriptions s JOIN public.clients c ON c.id = s.client_id
    WHERE s.id = p_subscription_id AND c.auth_user_id = p_auth_user_id
  ) THEN
    RAISE EXCEPTION 'customer_self_service_conflict';
  END IF;

  -- Keep the anchor check under the same ownership and lock as the delegate.
  IF p_action IN ('slide_next_cycle', 'skip_next_cycle', 'order_now') THEN
    SELECT subscription.next_cycle_at
      INTO v_anchor_before
      FROM public.subscriptions subscription
      JOIN public.clients client ON client.id = subscription.client_id
     WHERE subscription.id = p_subscription_id
       AND client.auth_user_id = p_auth_user_id
     FOR UPDATE OF subscription;
  END IF;

  v_response := public.customer_self_service_apply_action_before_anchor_fence(
    p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
  );

  -- A date edit may commit while the delegate waits for the subscription.
  IF v_response #>> '{subscriptionAction,status}' = 'replayed'
    AND EXISTS (
      SELECT 1 FROM public.subscription_events
      WHERE id = (v_response #>> '{subscriptionAction,eventId}')::uuid
        AND event_type = 'subscription.customer_self_service.set_pause_resume_date'
    )
  THEN
    RAISE EXCEPTION 'customer_self_service_conflict';
  END IF;

  IF v_anchor_before IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM public.subscriptions subscription
       WHERE subscription.id = p_subscription_id
         AND subscription.next_cycle_at IS DISTINCT FROM v_anchor_before
    )
    AND EXISTS (
      SELECT 1
        FROM public.subscription_cycles cycle
       WHERE cycle.subscription_id = p_subscription_id
         AND cycle.scheduled_at = v_anchor_before
         AND cycle.status IN ('retry_scheduled', 'payment_failed')
    )
  THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  RETURN v_response;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_auto_resume_due(p_limit integer DEFAULT 100, p_now timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scanned integer := 0;
  v_resumed integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_row record;
  v_subscription public.subscriptions%ROWTYPE;
  v_window public.subscription_pause_windows%ROWTYPE;
  v_next_cycle_at timestamptz;
  v_event_id uuid;
  v_idempotency_key text;
BEGIN
  -- Lock the subscription before the window, as customer resume and date edits do.
  FOR v_row IN
    SELECT pw.id AS pause_window_id, pw.subscription_id
    FROM public.subscription_pause_windows pw
    JOIN public.subscriptions s ON s.id = pw.subscription_id
    WHERE pw.resumed_at IS NULL
      AND private.customer_pause_duration(pw.pause_preset) IS NOT NULL
      AND pw.ends_at IS NOT NULL
      AND pw.ends_at <= p_now
      AND s.status = 'paused'
      AND private.customer_pause_window_is_current(pw)
    ORDER BY pw.ends_at, pw.id
    FOR UPDATE OF s SKIP LOCKED
    LIMIT GREATEST(COALESCE(p_limit, 0), 0)
  LOOP
    v_scanned := v_scanned + 1;
    BEGIN
      SELECT *
      INTO v_subscription
      FROM public.subscriptions
      WHERE id = v_row.subscription_id
      FOR UPDATE;

      SELECT * INTO v_window
      FROM public.subscription_pause_windows
      WHERE id = v_row.pause_window_id
      FOR UPDATE;

      IF NOT FOUND
        OR private.customer_pause_duration(v_window.pause_preset) IS NULL
        OR v_window.ends_at IS NULL
        OR v_window.ends_at > p_now
        OR NOT private.customer_pause_window_is_current(v_window)
        OR v_subscription.status <> 'paused'
        OR v_subscription.payment_method_kind IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_kind, '')) = ''
        OR v_subscription.payment_method_ref IS NULL
        OR btrim(COALESCE(v_subscription.payment_method_ref, '')) = ''
        OR v_subscription.next_cycle_at IS NULL
        OR COALESCE(v_subscription.cadence_days, 0) <= 0
        OR NOT EXISTS (
          SELECT 1
          FROM public.subscription_lines sl
          WHERE sl.subscription_id = v_row.subscription_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_dunning_cases dc
          WHERE dc.subscription_id = v_row.subscription_id
            AND dc.status = 'open'
        )
        OR EXISTS (
          SELECT 1
          FROM public.subscription_cycles c
          WHERE c.subscription_id = v_row.subscription_id
            AND c.scheduled_at = v_subscription.next_cycle_at
            AND c.status = 'paid'
        )
        -- Any cycle in the statuses that hide the subscription from
        -- subscription_list_due_for_renewal, at any scheduled_at. Promoting
        -- past one of these produces an `active` row no renewal lane will ever
        -- list.
        OR EXISTS (
          SELECT 1
          FROM public.subscription_cycles c
          WHERE c.subscription_id = v_row.subscription_id
            AND c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
        )
        OR EXISTS (
          SELECT 1
          FROM public.commerce_orders o
          LEFT JOIN public.subscription_cycles c ON c.id = o.subscription_cycle_id
          WHERE o.subscription_id = v_row.subscription_id
            AND o.status IN ('paid', 'fulfillment_pending', 'fulfilled')
            AND (
              o.subscription_cycle_id IS NULL
              OR c.scheduled_at = v_subscription.next_cycle_at
              OR c.status IN ('payment_pending', 'paid')
            )
        )
      THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      v_next_cycle_at := greatest(
        v_subscription.next_cycle_at + (v_window.ends_at - v_window.starts_at), p_now
      );

      v_idempotency_key := 'subscription_auto_resume:' || v_row.pause_window_id::text;

      INSERT INTO public.subscription_events (
        subscription_id,
        event_type,
        idempotency_key,
        payload,
        occurred_at
      )
      VALUES (
        v_row.subscription_id,
        'subscription.system.auto_resume',
        v_idempotency_key,
        jsonb_build_object(
          'action', 'auto_resume',
          'pauseWindowId', v_row.pause_window_id,
          'pausePreset', v_window.pause_preset,
          'resumeAt', v_window.ends_at,
          'nextCycleAt', v_next_cycle_at,
          'policy', jsonb_build_object(
            'requiresPaymentMethod', true,
            'blocksOpenDunning', true,
            'blocksLockedUpcomingCycle', true
          )
        ),
        p_now
      )
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING id INTO v_event_id;

      IF v_event_id IS NULL THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      UPDATE public.subscriptions
      SET status = 'active',
          next_cycle_at = v_next_cycle_at,
          updated_at = p_now
      WHERE id = v_row.subscription_id;

      UPDATE public.subscription_pause_windows
      SET resumed_at = p_now,
          updated_at = p_now,
          event_id = COALESCE(v_event_id, event_id)
      WHERE id = v_row.pause_window_id
        AND resumed_at IS NULL;

      v_resumed := v_resumed + 1;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failed = 0,
    'scanned', v_scanned,
    'resumed', v_resumed,
    'skipped', v_skipped,
    'failed', v_failed
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_dispatch_pause_reminders(p_limit integer DEFAULT 100, p_now timestamp with time zone DEFAULT now(), p_reminder_window interval DEFAULT '3 days'::interval) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scanned integer := 0;
  v_queued integer := 0;
  v_skipped integer := 0;
  v_failed integer := 0;
  v_row record;
  v_inserted integer;
  v_window_key text;
  v_next_delivery_at timestamptz;
BEGIN
  FOR v_row IN
    SELECT
      pw.id AS pause_window_id,
      pw.subscription_id,
      pw.pause_preset,
      pw.starts_at,
      pw.ends_at,
      s.client_id,
      s.next_cycle_at
    FROM public.subscription_pause_windows pw
    JOIN public.subscriptions s ON s.id = pw.subscription_id
    WHERE pw.resumed_at IS NULL
      AND private.customer_pause_duration(pw.pause_preset) IS NOT NULL
      AND pw.ends_at IS NOT NULL
      AND pw.ends_at > p_now
      AND pw.ends_at <= p_now + p_reminder_window
      AND s.status = 'paused'
      AND private.customer_pause_window_is_current(pw)
    ORDER BY pw.ends_at, pw.id
    LIMIT GREATEST(COALESCE(p_limit, 0), 0)
  LOOP
    v_scanned := v_scanned + 1;
    BEGIN
      v_next_delivery_at := greatest(v_row.next_cycle_at + (v_row.ends_at - v_row.starts_at), v_row.ends_at);
      v_window_key := 'subscription_pause_reminder:' || v_row.pause_window_id::text;

      INSERT INTO public.outbox_events (
        aggregate_type,
        aggregate_id,
        event_type,
        idempotency_key,
        payload,
        metadata
      )
      SELECT
        'subscription',
        v_row.subscription_id,
        'subscription.pause_reminder_due',
        v_window_key || ':' || extract(epoch FROM v_row.ends_at)::text,
        jsonb_build_object(
          'subscriptionId', v_row.subscription_id,
          'clientId', v_row.client_id,
          'pauseWindowId', v_row.pause_window_id,
          'pausePreset', v_row.pause_preset,
          'pauseEndsAt', v_row.ends_at,
          'nextDeliveryAt', v_next_delivery_at,
          'resumeAt', v_next_delivery_at,
          'occurredAt', p_now
        ),
        jsonb_build_object('source', 'subscription_dispatch_pause_reminders')
      WHERE NOT EXISTS (
        SELECT 1 FROM public.outbox_events AS prior
        WHERE prior.event_type = 'subscription.pause_reminder_due'
          AND prior.idempotency_key = v_window_key
          AND (prior.payload->>'pauseEndsAt')::timestamptz = v_row.ends_at
      )
      ON CONFLICT (event_type, idempotency_key) DO NOTHING;

      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      IF v_inserted > 0 THEN
        v_queued := v_queued + 1;
      ELSE
        v_skipped := v_skipped + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_failed := v_failed + 1;
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failed = 0,
    'scanned', v_scanned,
    'queued', v_queued,
    'sent', 0,
    'skipped', v_skipped,
    'failed', v_failed
  );
END;
$$;

CREATE OR REPLACE VIEW public.subscription_retention_outcomes AS
 SELECT id AS event_id,
    subscription_id,
    event_type,
    occurred_at,
    NULLIF((payload #>> '{payload,survey,reasonCode}'::text[]), ''::text) AS cancel_reason_code,
    NULLIF((payload #>> '{payload,survey,comment}'::text[]), ''::text) AS cancel_comment,
    NULLIF((payload #>> '{payload,survey,acceptedSaveOfferId}'::text[]), ''::text) AS accepted_save_offer_id,
    NULLIF((payload #>> '{payload,saveOffer,offerId}'::text[]), ''::text) AS save_offer_id,
    NULLIF((payload #>> '{payload,saveOffer,kind}'::text[]), ''::text) AS save_offer_kind,
        CASE
            WHEN ((payload #>> '{payload,saveOffer,accepted}'::text[]) = 'true'::text) THEN true
            WHEN ((payload #>> '{payload,saveOffer,accepted}'::text[]) = 'false'::text) THEN false
            ELSE NULL::boolean
        END AS save_offer_accepted,
    NULLIF((payload #>> '{payload,saveOffer,externalOfferRef}'::text[]), ''::text) AS external_offer_ref
   FROM public.subscription_events e
  WHERE event_type = 'subscription.customer_self_service.set_pause_resume_date'
     OR (event_type IN (
       'subscription.customer_self_service.cancel',
       'subscription.customer_self_service.pause',
       'subscription.customer_self_service.skip_next_cycle',
       'subscription.customer_self_service.slide_next_cycle',
       'subscription.customer_self_service.resize_bundle'
     ) AND (payload #> '{payload,survey}' IS NOT NULL OR payload #> '{payload,saveOffer}' IS NOT NULL));

CREATE FUNCTION public.customer_self_service_account_retention(
  p_client_id uuid, p_subscription_ids uuid[], p_now timestamptz DEFAULT now()
)
RETURNS TABLE(subscription_id uuid, retention jsonb, pause_resume_preview jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.id,
    jsonb_build_object('nudges', jsonb_build_object(
      'onSkip', latest_skip.id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.subscription_events change
        WHERE change.subscription_id = s.id
          AND change.occurred_at BETWEEN latest_skip.occurred_at AND p_now
          AND (change.occurred_at, change.created_at, change.id) >
              (latest_skip.occurred_at, latest_skip.created_at, latest_skip.id)
          AND change.event_type IN (
            'subscription.customer_self_service.swap_recipe',
            'subscription.customer_self_service.add_addon',
            'subscription.customer_self_service.remove_addon',
            'subscription.customer_self_service.update_addon_quantity',
            'subscription.customer_self_service.update_plan_length',
            'subscription.customer_self_service.update_recipe_mix',
            'subscription.customer_self_service.set_portion_mode',
            'subscription.customer_self_service.update_package_template',
            'subscription.customer_self_service.update_bundle',
            'subscription.customer_self_service.resize_bundle',
            'subscription.package_changed'
          )
      ),
      'onReschedule', EXISTS (
        SELECT 1 FROM public.subscription_events slide
        WHERE slide.subscription_id = s.id
          AND slide.occurred_at BETWEEN coalesce(cycle_boundary.scheduled_at, '-infinity'::timestamptz) AND p_now
          AND slide.event_type = 'subscription.customer_self_service.slide_next_cycle'
          AND coalesce(slide.actor_kind, 'customer') = 'customer'
      )
    )),
    CASE WHEN s.next_cycle_at IS NOT NULL AND (s.status = 'active' OR indefinite.id IS NOT NULL) THEN (
      SELECT jsonb_object_agg(preset, jsonb_build_object(
        'resumesAt', forecast.end_at,
        'nextCycleAt', greatest(forecast.end_at, s.next_cycle_at + (forecast.end_at - coalesce(indefinite.starts_at, p_now)))
      ))
      FROM (VALUES ('2_weeks'), ('1_month'), ('2_months')) AS choices(preset)
      CROSS JOIN LATERAL (SELECT p_now + private.customer_pause_duration(preset) AS end_at) forecast
    ) END
  FROM public.subscriptions s
  JOIN (SELECT DISTINCT id FROM unnest(p_subscription_ids[1:50]) AS scope(id)) visible ON visible.id = s.id
  LEFT JOIN LATERAL (
    SELECT coalesce(c.paid_at, c.scheduled_at) AS paid_at
    FROM public.subscription_cycles c
    WHERE c.subscription_id = s.id AND c.status = 'paid'
      AND coalesce(c.paid_at, c.scheduled_at) <= p_now
    ORDER BY coalesce(c.paid_at, c.scheduled_at) DESC LIMIT 1
  ) last_payment ON true
  LEFT JOIN LATERAL (
    SELECT c.scheduled_at FROM public.subscription_cycles c
    WHERE c.subscription_id = s.id AND c.scheduled_at <= p_now
    ORDER BY c.scheduled_at DESC, c.cycle_number DESC OFFSET 2 LIMIT 1
  ) cycle_boundary ON true
  LEFT JOIN LATERAL (
    SELECT e.id, e.occurred_at, e.created_at FROM public.subscription_events e
    WHERE e.subscription_id = s.id AND e.event_type = 'subscription.customer_self_service.skip_next_cycle'
      AND e.occurred_at > coalesce(last_payment.paid_at, '-infinity'::timestamptz)
      AND e.occurred_at <= p_now AND coalesce(e.actor_kind, 'customer') = 'customer'
    ORDER BY e.occurred_at DESC, e.created_at DESC, e.id DESC LIMIT 1
  ) latest_skip ON true
  LEFT JOIN LATERAL (
    SELECT w AS window_row, w.id, w.starts_at, w.pause_preset, w.ends_at
    FROM public.subscription_pause_windows w
    WHERE w.subscription_id = s.id AND s.status = 'paused' AND w.resumed_at IS NULL
    ORDER BY w.starts_at DESC, w.created_at DESC LIMIT 1
  ) indefinite ON indefinite.pause_preset = 'indefinite' AND indefinite.ends_at IS NULL
    AND private.customer_pause_window_is_current(indefinite.window_row)
  WHERE s.client_id = p_client_id;
$$;

REVOKE ALL ON FUNCTION public.customer_self_service_account_retention(uuid, uuid[], timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_self_service_account_retention(uuid, uuid[], timestamptz)
  TO service_role;
