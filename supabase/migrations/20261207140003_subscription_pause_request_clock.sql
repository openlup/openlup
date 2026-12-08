-- Call under the subscription lock. In READ COMMITTED this query sees
-- earlier writers that committed during the lock wait. Compare with the
-- transaction clock, also used by the created_at defaults.
CREATE FUNCTION private.customer_assert_pause_request_clock(p_subscription_id uuid, p_requested_at timestamptz)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT isfinite(p_requested_at) THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_request_clock';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscription_pause_windows w
    WHERE w.subscription_id = p_subscription_id
      AND isfinite(w.starts_at) AND isfinite(w.created_at) AND w.starts_at <= now()
      AND (w.starts_at, w.created_at) > (p_requested_at, now())
  ) OR EXISTS (
    SELECT 1 FROM public.subscription_events e
    WHERE e.subscription_id = p_subscription_id
      AND e.event_type IN (
        'subscription.customer_self_service.pause',
        'subscription.customer_self_service.resume',
        'subscription.customer_self_service.cancel',
        'subscription.customer_self_service.reactivate',
        'subscription.customer_self_service.set_pause_resume_date',
        'subscription.system.auto_resume',
        'subscription.paused'
      )
      AND isfinite(e.occurred_at) AND isfinite(e.created_at) AND e.occurred_at <= now()
      AND (e.occurred_at, e.created_at) > (p_requested_at, now())
  ) THEN
    RAISE EXCEPTION 'customer_self_service_invalid_pause_request_clock';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.customer_assert_pause_request_clock(uuid,timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.customer_set_pause_resume_date(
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

  PERFORM private.customer_assert_pause_request_clock(target_subscription, requested_at);
  -- Give fixed-snapshot writers a serialization conflict even for a date-only edit.
  UPDATE public.subscriptions SET updated_at = updated_at WHERE id = target_subscription;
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
    PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);
    v_pause_ends_at := p_requested_at + private.customer_pause_duration(v_pause_preset);
    UPDATE public.subscriptions SET status = 'paused', updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
    INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, ends_at, reason, idempotency_key)
    VALUES (p_subscription_id, v_pause_preset, p_requested_at, v_pause_ends_at, v_reason, p_idempotency_key)
    ON CONFLICT (subscription_id, idempotency_key) DO NOTHING;
  ELSIF p_action = 'resume' THEN
    IF v_subscription.status <> 'paused' THEN RAISE EXCEPTION 'customer_self_service_invalid_transition'; END IF;
    PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);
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
    PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);
    UPDATE public.subscriptions SET status = 'cancelled', ended_at = COALESCE(ended_at, p_requested_at),
           cancellation_reason = COALESCE(NULLIF(v_payload #>> '{survey,reasonCode}', ''), v_reason),
           updated_at = p_requested_at
     WHERE id = p_subscription_id RETURNING * INTO v_subscription;
  ELSIF p_action = 'reactivate' THEN
    IF v_subscription.status <> 'cancelled' THEN RAISE EXCEPTION 'customer_self_service_invalid_transition'; END IF;
    PERFORM public.customer_self_service_assert_no_locked_cycle(p_subscription_id, v_subscription.next_cycle_at);
    PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);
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

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_action_before_moq(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_client_id uuid;
  v_subscription_status text;
  v_closed_case_ids uuid[] := ARRAY[]::uuid[];
  v_result jsonb;
BEGIN
  IF p_action = 'reactivate' THEN
    v_result := public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
    IF v_result #>> '{subscriptionAction,status}' = 'applied' THEN
      WITH closed_cases AS (
        UPDATE public.subscription_dunning_cases dunning_case
           SET status = 'cancelled',
               next_retry_at = NULL,
               last_event_at = p_requested_at,
               updated_at = p_requested_at,
               metadata = dunning_case.metadata || jsonb_build_object(
                 'closedReason', 'subscription_cancelled',
                 'cancelRequestedAt', p_requested_at
               )
         WHERE dunning_case.subscription_id = p_subscription_id
           AND dunning_case.status = 'expired'
        RETURNING dunning_case.id
      )
      SELECT COALESCE(array_agg(closed_cases.id), ARRAY[]::uuid[])
        INTO v_closed_case_ids
        FROM closed_cases;

      UPDATE public.subscription_payment_recovery_tokens token
         SET revoked_at = COALESCE(token.revoked_at, p_requested_at),
             updated_at = p_requested_at
       WHERE token.case_id = ANY(v_closed_case_ids)
         AND token.used_at IS NULL
         AND token.revoked_at IS NULL;

      UPDATE public.subscription_dunning_notifications notification
         SET status = 'skipped',
             recovery_url_path = NULL,
             provider_error = 'subscription_cancelled',
             updated_at = p_requested_at
       WHERE notification.case_id = ANY(v_closed_case_ids)
         AND notification.status = 'queued';

      UPDATE public.subscription_cycles cycle
         SET status = 'cancelled',
             next_retry_at = NULL,
             renewal_quarantined_until = NULL,
             failure_reason = COALESCE(cycle.failure_reason, 'subscription_cancelled'),
             updated_at = p_requested_at
       WHERE cycle.subscription_id = p_subscription_id
         AND cycle.status = 'payment_failed';
    END IF;
    RETURN v_result;
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('pause', 'cancel') THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT client.id
    INTO v_client_id
    FROM public.clients client
   WHERE client.auth_user_id = p_auth_user_id;

  SELECT subscription.status
    INTO v_subscription_status
    FROM public.subscriptions subscription
   WHERE subscription.id = p_subscription_id
     AND subscription.client_id = v_client_id
   FOR UPDATE;

  IF NOT FOUND
    OR (p_action = 'pause' AND v_subscription_status <> 'active')
    OR (p_action = 'cancel' AND v_subscription_status NOT IN ('active', 'paused'))
    OR EXISTS (
      SELECT 1
        FROM public.subscription_events event
       WHERE event.subscription_id = p_subscription_id
         AND event.idempotency_key = p_idempotency_key
    )
  THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.commerce_payment_intents payment_intent
      JOIN public.commerce_payment_attempts payment_attempt
        ON payment_attempt.payment_intent_id = payment_intent.id
     WHERE payment_intent.subscription_id = p_subscription_id
       AND payment_intent.target_kind = 'subscription_cycle'
       AND payment_attempt.status IN (
         'created', 'sent_to_provider', 'requires_action', 'processing'
       )
  ) THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  -- A provider attempt is admitted in one transaction and executed immediately
  -- afterwards. If admission won the subscription lock, pause must not confirm
  -- in that narrow gap; the customer retries after the attempt is terminal.
  IF p_action = 'pause' THEN
    RETURN public.customer_self_service_apply_action_before_dunning_cancel(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);

  WITH closed_cases AS (
    UPDATE public.subscription_dunning_cases dunning_case
       SET status = 'cancelled',
           next_retry_at = NULL,
           last_event_at = p_requested_at,
           updated_at = p_requested_at,
           metadata = dunning_case.metadata || jsonb_build_object(
             'closedReason', 'subscription_cancelled',
             'cancelRequestedAt', p_requested_at
           )
     WHERE dunning_case.subscription_id = p_subscription_id
       AND dunning_case.status IN ('open', 'expired')
    RETURNING dunning_case.id
  )
  SELECT COALESCE(array_agg(closed_cases.id), ARRAY[]::uuid[])
    INTO v_closed_case_ids
    FROM closed_cases;

  UPDATE public.subscription_payment_recovery_tokens token
     SET revoked_at = COALESCE(token.revoked_at, p_requested_at),
         updated_at = p_requested_at
   WHERE token.case_id = ANY(v_closed_case_ids)
     AND token.used_at IS NULL
     AND token.revoked_at IS NULL;

  UPDATE public.subscription_dunning_notifications notification
     SET status = 'skipped',
         recovery_url_path = NULL,
         provider_error = 'subscription_cancelled',
         updated_at = p_requested_at
   WHERE notification.case_id = ANY(v_closed_case_ids)
     AND notification.status = 'queued';

  -- No provider call is in flight (guard above), so the unpaid renewal artifacts
  -- are terminalized in the same transaction as the customer's cancellation.
  UPDATE public.commerce_payment_intents payment_intent
     SET status = 'cancelled',
         failure_reason = 'subscription_cancelled',
         updated_at = p_requested_at
   WHERE payment_intent.subscription_id = p_subscription_id
     AND payment_intent.target_kind = 'subscription_cycle'
     AND payment_intent.status IN ('created', 'processing', 'failed')
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_attempts payment_attempt
        WHERE payment_attempt.payment_intent_id = payment_intent.id
          AND payment_attempt.status IN ('created', 'sent_to_provider', 'requires_action', 'processing')
     );

  UPDATE public.subscription_cycles cycle
     SET status = 'cancelled',
         next_retry_at = NULL,
         renewal_quarantined_until = NULL,
         failure_reason = COALESCE(cycle.failure_reason, 'subscription_cancelled'),
         updated_at = p_requested_at
   WHERE cycle.subscription_id = p_subscription_id
     AND cycle.status IN ('payment_pending', 'retry_scheduled', 'payment_failed');

  -- The cancellation trigger releases reservations for these pending orders.
  UPDATE public.commerce_orders order_row
     SET status = 'cancelled',
         metadata = order_row.metadata || jsonb_build_object(
           'paymentStatus', 'cancelled',
           'cancelReason', 'subscription_cancelled',
           'source', 'customer_self_service.cancel'
         ),
         updated_at = p_requested_at
   WHERE order_row.subscription_id = p_subscription_id
     AND order_row.mode = 'subscription_cycle'
     AND order_row.status = 'pending_payment'
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_intents payment_intent
         LEFT JOIN public.commerce_payment_attempts payment_attempt
           ON payment_attempt.payment_intent_id = payment_intent.id
        WHERE payment_intent.order_id = order_row.id
          AND (
            payment_intent.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed')
            OR payment_attempt.status = 'succeeded'
          )
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.commerce_payment_intents payment_intent
         JOIN public.commerce_payment_attempts payment_attempt
           ON payment_attempt.payment_intent_id = payment_intent.id
        WHERE payment_intent.order_id = order_row.id
          AND payment_attempt.status IN ('created', 'sent_to_provider', 'requires_action', 'processing')
     );

  RETURN public.customer_self_service_apply_action_before_dunning_cancel(
    p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_action_before_anchor_fence(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_client_id uuid;
  v_subscription public.subscriptions%ROWTYPE;
  v_latest_case_status text;
  v_stale_cycle_id uuid;
BEGIN
  IF p_action IS DISTINCT FROM 'resume' THEN
    RETURN public.customer_self_service_apply_action_before_resume_terminalizes(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  -- The delegate refuses a short or missing key before it reads anything.
  IF p_idempotency_key IS NULL OR char_length(trim(p_idempotency_key)) < 8 THEN
    RETURN public.customer_self_service_apply_action_before_resume_terminalizes(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT client.id
    INTO v_client_id
    FROM public.clients client
   WHERE client.auth_user_id = p_auth_user_id;

  SELECT *
    INTO v_subscription
    FROM public.subscriptions subscription
   WHERE subscription.id = p_subscription_id
     AND subscription.client_id = v_client_id
   FOR UPDATE;

  -- An unknown client, a foreign subscription, an idempotency replay, a status
  -- that forbids the transition and an open dunning case are the delegate's
  -- refusals and stay word for word its own. The replay test in particular must
  -- run before this wrapper can write: a key that already produced an event
  -- still answers `replayed` and must terminalize nothing.
  IF NOT FOUND
    OR v_subscription.status <> 'paused'
    OR EXISTS (
      SELECT 1
        FROM public.subscription_events event
       WHERE event.subscription_id = p_subscription_id
         AND event.idempotency_key = p_idempotency_key
    )
    OR EXISTS (
      SELECT 1
        FROM public.subscription_dunning_cases dunning_case
       WHERE dunning_case.subscription_id = p_subscription_id
         AND dunning_case.status = 'open'
    )
  THEN
    RETURN public.customer_self_service_apply_action_before_resume_terminalizes(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT dunning_case.status
    INTO v_latest_case_status
    FROM public.subscription_dunning_cases dunning_case
   WHERE dunning_case.subscription_id = p_subscription_id
   ORDER BY dunning_case.opened_at DESC, dunning_case.id DESC
   LIMIT 1;

  -- 20260809090001 owns the expired case, including its own terminalization,
  -- its charge-timing confirmation and its unattended-charge refusal.
  IF v_latest_case_status IS NOT DISTINCT FROM 'expired' THEN
    RETURN public.customer_self_service_apply_action_before_resume_terminalizes(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.subscription_cycles cycle
     WHERE cycle.subscription_id = p_subscription_id
       AND cycle.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
  ) THEN
    -- Refuse rather than cancel an order the payer may still be paying. This is
    -- the helper's own in-flight predicate, restated so the two cannot disagree,
    -- asked one step earlier so the customer gets a renderable reason instead of
    -- the helper's raw 55006.
    IF EXISTS (
      SELECT 1
        FROM public.commerce_payment_intents payment_intent
        JOIN public.commerce_payment_attempts payment_attempt
          ON payment_attempt.payment_intent_id = payment_intent.id
       WHERE payment_intent.subscription_id = p_subscription_id
         AND payment_intent.target_kind = 'subscription_cycle'
         AND payment_attempt.status IN (
           'created', 'sent_to_provider', 'requires_action', 'processing'
         )
    ) THEN
      RAISE EXCEPTION 'customer_self_service_payment_blocked_attempt_in_flight';
    END IF;

    PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);

    FOR v_stale_cycle_id IN
      SELECT cycle.id
        FROM public.subscription_cycles cycle
       WHERE cycle.subscription_id = p_subscription_id
         AND cycle.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
       ORDER BY cycle.cycle_number, cycle.id
    LOOP
      PERFORM public.subscription_terminalize_unpaid_cycle_artifacts(
        p_subscription_id,
        v_stale_cycle_id,
        p_requested_at,
        'subscription_resumed_with_unpaid_cycle'
      );
    END LOOP;
  END IF;

  RETURN public.customer_self_service_apply_action_before_resume_terminalizes(
    p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_action_before_resume_terminalizes(p_auth_user_id uuid, p_idempotency_key text, p_subscription_id uuid, p_action text, p_payload jsonb DEFAULT '{}'::jsonb, p_requested_at timestamp with time zone DEFAULT now()) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_client_id uuid;
  v_subscription public.subscriptions%ROWTYPE;
  v_latest_case_status text;
  v_resume jsonb;
BEGIN
  IF p_action IS DISTINCT FROM 'resume' THEN
    RETURN public.customer_self_service_apply_action_before_expired_resume(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT client.id
    INTO v_client_id
    FROM public.clients client
   WHERE client.auth_user_id = p_auth_user_id;

  SELECT *
    INTO v_subscription
    FROM public.subscriptions subscription
   WHERE subscription.id = p_subscription_id
     AND subscription.client_id = v_client_id
   FOR UPDATE;

  -- Ownership, idempotency replay and the paused-status transition rule are the
  -- delegate's to answer and keep answering; this wrapper only decides whether
  -- the expired-dunning rail applies.
  IF NOT FOUND
    OR v_subscription.status <> 'paused'
    OR EXISTS (
      SELECT 1
        FROM public.subscription_events event
       WHERE event.subscription_id = p_subscription_id
         AND event.idempotency_key = p_idempotency_key
    )
  THEN
    RETURN public.customer_self_service_apply_action_before_expired_resume(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  SELECT dunning_case.status
    INTO v_latest_case_status
    FROM public.subscription_dunning_cases dunning_case
   WHERE dunning_case.subscription_id = p_subscription_id
   ORDER BY dunning_case.opened_at DESC, dunning_case.id DESC
   LIMIT 1;

  IF v_latest_case_status IS DISTINCT FROM 'expired' THEN
    RETURN public.customer_self_service_apply_action_before_expired_resume(
      p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
    );
  END IF;

  -- Billing that had stopped starts again here, so the same confirmation
  -- `order_now` and `reactivate` require is required of this resume.
  IF COALESCE(p_payload->'confirmedChargeTiming', 'false'::jsonb) <> 'true'::jsonb THEN
    RAISE EXCEPTION 'customer_self_service_charge_timing_not_confirmed';
  END IF;

  IF NOT public.subscription_method_chargeable_unattended(p_subscription_id, p_requested_at) THEN
    RAISE EXCEPTION 'customer_self_service_payment_method_not_chargeable';
  END IF;

  PERFORM private.customer_assert_pause_request_clock(p_subscription_id, p_requested_at);

  v_resume := public.subscription_resume_after_expired_dunning(
    p_idempotency_key,
    p_subscription_id,
    NULL,
    NULL,
    p_requested_at,
    'customer_self_service.resume'
  );

  SELECT *
    INTO v_subscription
    FROM public.subscriptions
   WHERE id = p_subscription_id;

  RETURN public.customer_self_service_subscription_action_response(
    v_subscription,
    p_action,
    'applied',
    (v_resume #>> '{subscriptionResumeAfterExpiredDunning,eventId}')::uuid
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.customer_support_apply_subscription_action_v1(p_operator_id uuid, p_subscription_id uuid, p_action text, p_payload jsonb, p_expected_version integer, p_idempotency_key text, p_now timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_existing public.customer_support_subscription_commands%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_subject public.clients%ROWTYPE;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_delegate_payload jsonb;
  v_now timestamptz := CASE WHEN p_action IN ('pause', 'resume') AND NOT isfinite(p_now)
    THEN now() ELSE COALESCE(p_now, now()) END;
  v_fingerprint text;
  v_slide_min_days integer := 3;
  v_slide_target timestamptz;
  v_auth_user_id uuid;
  v_refusal_code text;
  v_outcome text;
  v_response jsonb;
  v_delegate jsonb;
  v_event_id uuid;
  v_audit_id uuid := gen_random_uuid();
  v_new_address jsonb;
  v_address_id uuid;
  v_address_before uuid;
  v_address public.addresses%ROWTYPE;
  v_parcel public.commerce_fulfillment_orders%ROWTYPE;
BEGIN
  -- Unknown or deactivated operators fail before any subscriber state is read.
  PERFORM public.communications_require_active_operator(p_operator_id);

  -- And the operator is a person. Re-derived from the administrator roster for the
  -- principal this call was handed, never taken from a claim the caller supplied. A
  -- principal with no administrator row answers NULL here and is unaffected.
  IF COALESCE((
    SELECT admin_row.is_machine_actor
      FROM public.admin_users AS admin_row
     WHERE admin_row.id = p_operator_id
  ), false) THEN
    RAISE EXCEPTION 'customer_support_command_requires_human' USING ERRCODE = '42501';
  END IF;

  IF p_subscription_id IS NULL
     OR COALESCE(p_action, '') NOT IN ('pause', 'resume', 'slide_next_cycle', 'change_shipping_address')
     OR jsonb_typeof(v_payload) <> 'object'
     OR p_expected_version IS NULL OR p_expected_version < 1
     OR char_length(btrim(COALESCE(p_idempotency_key, ''))) NOT BETWEEN 8 AND 200
  THEN
    RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
  END IF;

  -- The operator floor is a payload key so the chain keeps its arity. Range is closed
  -- here: an out-of-range floor is a malformed command, not a business refusal.
  IF v_payload ? 'slideMinDays' THEN
    IF COALESCE(v_payload->>'slideMinDays', '') !~ '^[0-9]{1,2}$' THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
    v_slide_min_days := (v_payload->>'slideMinDays')::integer;
    IF v_slide_min_days < 1 OR v_slide_min_days > 60 THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- The destination is named exactly one way. Both keys, or neither, is a shape the
  -- console cannot compose and an operator cannot type, so it is a malformed command
  -- rather than a refusal the ledger should record as a business answer. The field
  -- bounds below are the ones `addresses` itself enforces; failing them here means the
  -- operator is told the command was malformed instead of watching an INSERT abort the
  -- whole transaction after the delegate has already written the subscriber's event.
  IF p_action = 'change_shipping_address' THEN
    IF (v_payload ? 'shippingAddressId') = (v_payload ? 'newAddress') THEN
      RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
    END IF;
    IF v_payload ? 'shippingAddressId' THEN
      IF COALESCE(v_payload->>'shippingAddressId', '')
         !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN
        RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
      END IF;
    ELSE
      v_new_address := v_payload->'newAddress';
      IF jsonb_typeof(v_new_address) <> 'object'
         OR char_length(btrim(COALESCE(v_new_address->>'recipientName', ''))) NOT BETWEEN 1 AND 200
         OR char_length(btrim(COALESCE(v_new_address->>'line1', ''))) NOT BETWEEN 1 AND 200
         OR char_length(btrim(COALESCE(v_new_address->>'city', ''))) NOT BETWEEN 1 AND 200
         OR char_length(btrim(COALESCE(v_new_address->>'postalCode', ''))) NOT BETWEEN 1 AND 32
         OR char_length(btrim(COALESCE(v_new_address->>'country', ''))) NOT BETWEEN 2 AND 3
         OR (v_new_address ? 'line2'
             AND char_length(btrim(COALESCE(v_new_address->>'line2', ''))) NOT BETWEEN 1 AND 200)
         OR (v_new_address ? 'contactPhone'
             AND char_length(btrim(COALESCE(v_new_address->>'contactPhone', ''))) NOT BETWEEN 1 AND 64)
      THEN
        RAISE EXCEPTION 'customer_support_subscription_command_invalid' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  v_fingerprint := encode(
    pg_catalog.sha256(pg_catalog.convert_to(
      'subscription_action|' || p_action || '|' || p_subscription_id::text || '|'
      || p_expected_version::text || '|' || v_payload::text, 'utf8')),
    'hex');

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('customer-support-subscription:' || p_idempotency_key, 0)
  );

  SELECT * INTO v_existing
    FROM public.customer_support_subscription_commands AS command_row
   WHERE command_row.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing.payload_fingerprint <> v_fingerprint
       OR v_existing.operator_id <> p_operator_id
       OR v_existing.target_id <> p_subscription_id
       OR v_existing.command_kind <> 'subscription_action'
    THEN
      RAISE EXCEPTION 'customer_support_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_existing.response->>'outcome' IN ('refused', 'conflict') THEN
      RETURN v_existing.response;
    END IF;
    RETURN jsonb_set(v_existing.response, '{outcome}', '"replayed"'::jsonb, true);
  END IF;

  SELECT * INTO v_subscription
    FROM public.subscriptions AS subscription_row
   WHERE subscription_row.id = p_subscription_id
   FOR UPDATE;
  IF NOT FOUND THEN
    v_refusal_code := 'subscription_not_found';
  ELSE
    -- The subscriber's principal is resolved here, from the subscription's own client
    -- row. The caller neither knows it nor passes it; that is the security boundary.
    SELECT * INTO v_subject
      FROM public.clients AS subject_row
     WHERE subject_row.id = v_subscription.client_id;
    IF NOT FOUND THEN
      v_refusal_code := 'subject_not_found';
    ELSIF v_subject.auth_user_id IS NULL THEN
      -- The delegate resolves ownership through auth_user_id, so an unlinked subject has
      -- no self-service identity to act for. Refuse rather than invent one.
      v_refusal_code := 'subject_account_unlinked';
    ELSE
      v_auth_user_id := v_subject.auth_user_id;
    END IF;
  END IF;

  -- Captured before anything can move it, because it is what the ledger has to be able
  -- to read back when a customer asks who changed her address and what it was before.
  v_address_before := v_subscription.shipping_address_id;

  IF v_refusal_code IS NULL AND v_subscription.template_version <> p_expected_version THEN
    v_refusal_code := 'version_conflict';
  END IF;

  -- The one check this surface does not inherit, because the delegate does not make it.
  --
  -- The subscriber path reads the named address with `WHERE id = ... AND client_id =
  -- ...` and then tests `kind NOT IN ('shipping','both')`. When the row is not the
  -- subscriber's - or does not exist - `kind` comes back NULL, `NULL NOT IN (...)` is
  -- NULL, and the guard does not fire: the branch falls through and repoints the
  -- subscription at whatever id was named. Handing an operator's typo, or a stranger's
  -- address id, into that is not something this surface may do, so it is refused here
  -- under the delegate's own name for the same condition. This is a fence in FRONT of
  -- the delegate, not a second copy of a check that works: every check the delegate
  -- does make still runs there and is not restated here.
  IF v_refusal_code IS NULL
     AND p_action = 'change_shipping_address'
     AND v_payload ? 'shippingAddressId'
     AND NOT EXISTS (
       SELECT 1
         FROM public.addresses AS address_row
        WHERE address_row.id = (v_payload->>'shippingAddressId')::uuid
          AND address_row.client_id = v_subscription.client_id
          AND address_row.kind IN ('shipping', 'both')
     )
  THEN
    v_refusal_code := 'invalid_address';
  END IF;

  IF v_refusal_code IS NULL AND p_action = 'slide_next_cycle' THEN
    BEGIN
      v_slide_target := NULLIF(v_payload->>'newNextCycleAt', '')::timestamptz;
    EXCEPTION WHEN others THEN
      v_slide_target := NULL;
    END;

    IF v_slide_target IS NULL THEN
      v_refusal_code := 'slide_target_invalid';
    ELSIF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL THEN
      v_refusal_code := 'slide_not_available';
    ELSIF v_slide_target < v_now + (v_slide_min_days || ' days')::interval
       OR v_slide_target > v_now + interval '60 days'
    THEN
      v_refusal_code := 'slide_out_of_window';
    ELSIF (v_slide_target AT TIME ZONE 'UTC')::date
        = (v_subscription.next_cycle_at AT TIME ZONE 'UTC')::date
    THEN
      -- The operator gets the subscriber's same-calendar-day no-op, not a bypass of it.
      -- It keeps precedence over the two fences below: a no-op writes nothing, so it
      -- cannot arm a cycle beside a recovery retry or beside a missing method.
      v_outcome := 'noop';
    ELSIF v_slide_target < v_now + interval '3 days' THEN
      -- Below three days the band writes `next_cycle_at` itself instead of delegating,
      -- so these two fences are applied here or they are not applied at all. Scoped to
      -- the band on purpose: on every other target the delegate is still the single
      -- authority for them and must not be second-guessed here.
      IF EXISTS (
        SELECT 1
          FROM public.subscription_dunning_cases AS dunning_case
         WHERE dunning_case.subscription_id = p_subscription_id
           AND dunning_case.status = 'open'
      ) THEN
        -- Recovery retry already owns this subscription's billing. Arming the ordinary
        -- renewal lane beside it is the double-charge shape.
        v_refusal_code := 'payment_blocked';
      ELSIF v_subscription.payment_method_ref IS NULL THEN
        -- The renewal this would arm has nothing to charge, so it can only fail and
        -- open a fresh case.
        v_refusal_code := 'payment_blocked';
      END IF;
    END IF;
  END IF;

  IF v_refusal_code IS NOT NULL THEN
    v_outcome := CASE WHEN v_refusal_code = 'version_conflict' THEN 'conflict' ELSE 'refused' END;
    v_response := jsonb_build_object(
      'outcome', v_outcome,
      'action', p_action,
      'subscriptionId', p_subscription_id,
      'refusalCode', v_refusal_code
    );
  ELSIF v_outcome = 'noop' THEN
    v_response := jsonb_build_object(
      'outcome', 'noop',
      'action', p_action,
      'subscriptionId', p_subscription_id,
      'subscriptionStatus', v_subscription.status,
      'nextCycleAt', v_subscription.next_cycle_at,
      'templateVersion', v_subscription.template_version
    );
  ELSE
    v_delegate_payload := (v_payload - 'slideMinDays')
      || jsonb_build_object('actorKind', 'operator', 'operatorId', p_operator_id);

    -- Everything below that can refuse runs inside one block with an EXCEPTION clause,
    -- which is a real subtransaction: a refusal rolls back the attempted mutation and
    -- leaves the outer transaction free to write the receipt and the audit row at the end
    -- of this function. Without it a raised refusal aborted the whole command and the
    -- ledger recorded nothing - the one case a complaint most needs to be able to read.
    BEGIN
      IF p_action = 'slide_next_cycle'
         AND v_slide_target < v_now + interval '3 days'
      THEN
        -- The one band the delegate cannot accept, because its floor is a literal inside
        -- the deepest legacy body. Same guard, same event type, same response shape.
        PERFORM public.customer_self_service_assert_no_locked_cycle(
          p_subscription_id, v_subscription.next_cycle_at
        );
        UPDATE public.subscriptions AS subscription_row
           SET next_cycle_at = v_slide_target,
               updated_at = v_now
         WHERE subscription_row.id = p_subscription_id
        RETURNING * INTO v_subscription;

        INSERT INTO public.subscription_events (
          subscription_id, event_type, idempotency_key, payload, occurred_at, actor_kind
        ) VALUES (
          p_subscription_id,
          'subscription.customer_self_service.slide_next_cycle',
          p_idempotency_key,
          jsonb_build_object(
            'action', p_action,
            'payload', v_delegate_payload || jsonb_build_object('slideMinDays', v_slide_min_days),
            'quotePreviewId', NULL,
            'reason', NULLIF(v_payload->>'reason', ''),
            'priceAgreementPolicy', jsonb_build_object(
              'kind', 'lock_until_edit', 'proration', 'none',
              'cycleEffect', 'future_unlocked_cycles_only')
          ),
          v_now,
          'operator'
        )
        RETURNING id INTO v_event_id;

        v_response := jsonb_build_object(
          'outcome', 'applied',
          'action', p_action,
          'subscriptionId', p_subscription_id,
          'subscriptionStatus', v_subscription.status,
          'nextCycleAt', v_subscription.next_cycle_at,
          'templateVersion', v_subscription.template_version,
          'eventId', v_event_id,
          'appliedBy', 'operator_reschedule_band'
        );
      ELSE
        IF p_action = 'change_shipping_address' AND v_new_address IS NOT NULL THEN
          -- A new row, never an edit of an existing one. The row the subscription
          -- points at today is also what her delivered orders point at, and possibly
          -- what another subscription points at, so editing it in place would rewrite
          -- history and move somebody else's future cycle. `is_default` stays false
          -- and no configurator key is written, which is what the default-promoting
          -- trigger on this table keys on - a correction taken over the phone must not
          -- silently unseat the address the subscriber chose for herself. It is
          -- written inside this subtransaction so a delegate refusal below rolls it
          -- back and leaves no orphan row behind a command that changed nothing.
          INSERT INTO public.addresses (
            client_id, kind, line1, line2, city, postal_code, country,
            recipient_name, contact_phone, is_default, source
          ) VALUES (
            v_subject.id,
            'shipping',
            btrim(v_new_address->>'line1'),
            NULLIF(btrim(COALESCE(v_new_address->>'line2', '')), ''),
            btrim(v_new_address->>'city'),
            btrim(v_new_address->>'postalCode'),
            upper(btrim(v_new_address->>'country')),
            btrim(v_new_address->>'recipientName'),
            NULLIF(btrim(COALESCE(v_new_address->>'contactPhone', '')), ''),
            false,
            'admin'
          )
          RETURNING id INTO v_address_id;

          -- The delegate reads `shippingAddressId`, so the address it was told to use
          -- is the id just created. The typed-out address itself does not travel on:
          -- the event ledger records which row was chosen, not a second copy of the
          -- subscriber's street address.
          v_delegate_payload := (v_delegate_payload - 'newAddress')
            || jsonb_build_object('shippingAddressId', v_address_id);
        ELSIF p_action = 'change_shipping_address' THEN
          v_address_id := (v_payload->>'shippingAddressId')::uuid;
        END IF;

        v_delegate := public.customer_self_service_apply_subscription_action(
          v_auth_user_id, p_idempotency_key, p_subscription_id, p_action,
          v_delegate_payload, CASE WHEN p_action IN ('pause', 'resume') AND NOT isfinite(p_now) THEN p_now ELSE v_now END
        );

        -- Stamp the row the delegate just wrote so an operator action stays tellable from
        -- a subscriber action without the delegate having to know an operator exists.
        -- Addressed by the id the delegate returned, and only when the delegate actually
        -- wrote it: on `replayed` that id belongs to whoever acted first, so matching on
        -- (subscription, idempotency key) rewrote a subscriber's own historical event to
        -- `operator` whenever an operator reused a key the subscriber had already used.
        IF COALESCE(v_delegate #>> '{subscriptionAction,status}', 'applied') <> 'replayed' THEN
          UPDATE public.subscription_events AS event_row
             SET actor_kind = 'operator'
           WHERE event_row.id
                 = NULLIF(v_delegate #>> '{subscriptionAction,eventId}', '')::uuid;
        END IF;

        -- The parcel the subscriber is waiting for, when it can still be moved.
        --
        -- The pointer the delegate just changed reaches the NEXT cycle. If the current
        -- cycle's parcel has not been handed to a carrier yet, the operator promised
        -- something about a parcel this command has not touched, so it is repointed
        -- here. Only on `applied`: a `replayed` answer means the write already happened
        -- under a key somebody else spent, and repeating a repair against it would move
        -- rows this command did not author.
        --
        -- BOTH ROWS. The dispatch authority resolves the destination from the fulfilment
        -- row, so repointing the order alone satisfies every read a human performs and
        -- routes nothing. The snapshot is CONCATENATED, not rebuilt: it also carries the
        -- chosen delivery selection for a subscriber who collects from a pickup point,
        -- and rebuilding the object would drop that key and send the parcel to the last
        -- place a lower-precedence source happened to name.
        --
        -- The status is read under `FOR UPDATE` in this transaction, so the dispatch job
        -- cannot move it between the check and the write. Ineligible is a skip, not a
        -- refusal: the subscription really did change, and the honest answer to "did it
        -- work" is yes for every cycle after this one.
        IF p_action = 'change_shipping_address'
           AND COALESCE(v_delegate #>> '{subscriptionAction,status}', 'applied') = 'applied'
        THEN
          SELECT * INTO v_address
            FROM public.addresses AS address_row
           WHERE address_row.id = v_address_id;

          SELECT parcel_row.* INTO v_parcel
            FROM public.commerce_fulfillment_orders AS parcel_row
            JOIN public.commerce_orders AS order_row ON order_row.id = parcel_row.order_id
           WHERE order_row.subscription_id = p_subscription_id
             AND order_row.mode = 'subscription_cycle'
             AND order_row.client_id = v_subject.id
           ORDER BY order_row.created_at DESC, parcel_row.sequence_no DESC, parcel_row.id DESC
           LIMIT 1
           FOR UPDATE OF parcel_row;

          IF FOUND AND v_parcel.status IN ('created', 'packed', 'label_pending') THEN
            UPDATE public.commerce_orders AS order_row
               SET shipping_address_id = v_address_id,
                   updated_at = v_now
             WHERE order_row.id = v_parcel.order_id;

            UPDATE public.commerce_fulfillment_orders AS parcel_row
               SET shipping_address_id = v_address_id,
                   shipping_address_snapshot =
                     COALESCE(parcel_row.shipping_address_snapshot, '{}'::jsonb)
                     || jsonb_build_object(
                          'addressId', v_address.id,
                          'clientId', v_address.client_id,
                          'label', v_address.label,
                          'line1', v_address.line1,
                          'line2', v_address.line2,
                          'city', v_address.city,
                          'postalCode', v_address.postal_code,
                          'country', v_address.country,
                          'recipientName', v_address.recipient_name,
                          'contactPhone', v_address.contact_phone,
                          'companyName', v_address.company_name,
                          'taxId', v_address.tax_id,
                          'deliveryNotes', v_address.delivery_notes,
                          'courierInstructions', v_address.courier_instructions),
                   updated_at = v_now
             WHERE parcel_row.id = v_parcel.id;
          END IF;
        END IF;

        SELECT * INTO v_subscription
          FROM public.subscriptions AS subscription_row
         WHERE subscription_row.id = p_subscription_id;

        v_response := jsonb_build_object(
          'outcome', COALESCE(v_delegate #>> '{subscriptionAction,status}', 'applied'),
          'action', p_action,
          'subscriptionId', p_subscription_id,
          'subscriptionStatus', v_subscription.status,
          'nextCycleAt', v_subscription.next_cycle_at,
          'templateVersion', v_subscription.template_version,
          'eventId', NULLIF(v_delegate #>> '{subscriptionAction,eventId}', '')::uuid,
          'appliedBy', 'customer_self_service_delegate'
        );
      END IF;
    EXCEPTION WHEN raise_exception THEN
      -- Narrow on purpose. `raise_exception` is SQLSTATE P0001, what a bare
      -- `RAISE EXCEPTION '<literal>'` produces, so a unique violation, a serialization
      -- failure or a deadlock never reaches here. Of those, only the self-service refusal
      -- vocabulary is converted; every other P0001 is re-raised unchanged, because
      -- reporting an internal fault as a business refusal would tell the operator to
      -- retry a write that is broken.
      IF NOT starts_with(SQLERRM, 'customer_self_service_') THEN
        RAISE;
      END IF;
      v_refusal_code := substr(SQLERRM, char_length('customer_self_service_') + 1);
      v_outcome := 'refused';
      v_response := jsonb_build_object(
        'outcome', 'refused',
        'action', p_action,
        'subscriptionId', p_subscription_id,
        'refusalCode', v_refusal_code
      );
    END;
  END IF;

  -- Every command that reaches here leaves exactly one receipt and exactly one audit row,
  -- so a restart cannot reinterpret one and a complaint can be read. That now includes
  -- refusals, conflicts and the self-service refusals the block above converts. It does
  -- not include the malformed-command and idempotency-conflict raises before the advisory
  -- lock section, nor any `P0001` outside the `customer_self_service_` vocabulary: those
  -- still abort the command and record nothing.
  INSERT INTO public.customer_support_subscription_commands (
    idempotency_key, payload_fingerprint, operator_id, subject_id, target_id,
    command_kind, response, created_at
  ) VALUES (
    p_idempotency_key, v_fingerprint, p_operator_id,
    COALESCE(v_subject.id, v_subscription.client_id), p_subscription_id,
    'subscription_action', v_response, v_now
  );

  INSERT INTO public.customer_support_subscription_audit_events (
    id, operator_id, subject_id, target_id, command_kind, requested_action,
    idempotency_key, outcome, refusal_code, value_before, value_after, occurred_at
  ) VALUES (
    v_audit_id, p_operator_id,
    COALESCE(v_subject.id, v_subscription.client_id), p_subscription_id,
    'subscription_action', p_action, p_idempotency_key,
    v_response->>'outcome', v_refusal_code,
    -- The ledger records the value this command was about. For a reschedule that is
    -- the cycle date, as it always was; for an address change the two columns would
    -- otherwise hold a date nobody asked to move, and the one question the ledger
    -- exists to answer - what was the address before, and what is it now - would have
    -- no answer at all. `value_after` stays NULL on a refusal, because nothing moved.
    CASE WHEN p_action = 'change_shipping_address'
      THEN v_address_before::text
      ELSE NULLIF(v_payload->>'newNextCycleAt', '') END,
    CASE WHEN p_action = 'change_shipping_address'
      THEN CASE WHEN v_refusal_code IS NULL THEN v_address_id::text ELSE NULL END
      ELSE v_response->>'nextCycleAt' END,
    v_now
  );

  RETURN v_response;
END;
$_$;
