-- pgTAP: S01-PR1 security closure invariants for managed SQL.
BEGIN;
SELECT no_plan();

-- ===========================================================================
-- 1. [MED-06] Every SECURITY DEFINER routine in public/private ends in pg_temp
-- ===========================================================================
SELECT is(
  (
    SELECT count(*)::integer
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'private')
       AND p.prosecdef
       AND NOT EXISTS (
         SELECT 1
           FROM pg_catalog.pg_depend dep
          WHERE dep.classid = 'pg_catalog.pg_proc'::regclass
            AND dep.objid = p.oid
            AND dep.deptype = 'e'
       )
       AND NOT EXISTS (
         SELECT 1
           FROM pg_catalog.unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
          WHERE cfg ~ '^search_path=.*\mpg_temp\M\s*$'
       )
  ),
  0,
  '[MED-06] every SECURITY DEFINER routine in public/private sets search_path ending in pg_temp'
);

-- ===========================================================================
-- 2. [HIGH-06] submit_feedback_by_hash validation, no photo_urls write, one-time
-- ===========================================================================
INSERT INTO public.testers (
  id, first_name, last_name, email, phone, street, postal_code, city,
  country, pet_type, dog_name, gdpr_consent, verification_consent, status, delivered_at
) VALUES (
  'aa100000-0000-4000-8000-000000000001', 'Test', 'User',
  'sec-feedback@example.invalid', '+48111111111', 'Test 1', '00-001', 'Warszawa',
  'Polska', 'dog', 'Burek', true, true, 'delivered', now() - interval '2 days'
);
INSERT INTO public.feedback (id, tester_id, hash, photo_urls)
VALUES ('aa200000-0000-4000-8000-000000000001', 'aa100000-0000-4000-8000-000000000001',
        'sec-feedback-hash-1', ARRAY['existing/photo.jpg']::text[]);

SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.submit_feedback_by_hash('sec-feedback-hash-1', 6, 5, 5, 5, true, 'lamb', 'ok', ARRAY['evil/photo.jpg']) $$,
  '22023',
  'feedback_invalid_rating',
  '[HIGH-06] out-of-range rating is rejected'
);
SELECT is(
  public.submit_feedback_by_hash(
    'sec-feedback-hash-1', 5, 4, 5, 5, true, 'lamb', repeat('a', 4500), ARRAY['injected/photo.jpg']
  ),
  'success',
  '[HIGH-06] valid first submission succeeds'
);
SELECT throws_ok(
  $$ SELECT public.submit_feedback_by_hash('sec-feedback-hash-1', 1, 1, 1, 1, false, 'venison', 'overwrite') $$,
  '22023',
  'feedback_already_submitted',
  '[HIGH-06] second submission cannot overwrite already-submitted feedback'
);
RESET ROLE;

SELECT is(
  (SELECT photo_urls FROM public.feedback WHERE id = 'aa200000-0000-4000-8000-000000000001'),
  ARRAY['existing/photo.jpg']::text[],
  '[HIGH-06] submit_feedback_by_hash never overwrites photo_urls'
);
SELECT is(
  (SELECT length(open_feedback) FROM public.feedback WHERE id = 'aa200000-0000-4000-8000-000000000001'),
  4000,
  '[HIGH-06] open_feedback is capped at 4000 characters'
);

-- ===========================================================================
-- 3. [HIGH-07] public_record_signup_attempt ACL + IP short-circuit
-- ===========================================================================
SELECT ok(
  has_function_privilege('service_role', 'public.public_record_signup_attempt(text,text,text,integer,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.public_record_signup_attempt(text,text,text,integer,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.public_record_signup_attempt(text,text,text,integer,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.public_record_signup_attempt(text,text,text,integer,integer,integer)', 'EXECUTE'),
  '[HIGH-07] public_record_signup_attempt is service_role only'
);

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$ SELECT allowed, reason, attempts_by_ip, attempts_by_email FROM public.public_record_signup_attempt('waitlist', 'ip-h-1', 'em-h-1', 60, 1, 1) $$,
  $$ VALUES (true, NULL::text, 1, 1) $$,
  '[HIGH-07] first signup attempt is allowed'
);
SELECT results_eq(
  $$ SELECT allowed, reason, attempts_by_ip, attempts_by_email FROM public.public_record_signup_attempt('waitlist', 'ip-h-1', 'em-h-1', 60, 1, 1) $$,
  $$ VALUES (false, 'ip_quota'::text, 1, 0) $$,
  '[HIGH-07] ip_quota short-circuits before querying email count (returns attempts_by_email = 0)'
);
RESET ROLE;

-- ===========================================================================
-- 4. [HIGH-04] Canonical customer email for promotion codes
-- ===========================================================================
SELECT is(
  public.commerce_canonical_customer_email('  Alice.Smith+promo1@' || 'Googlemail.com '),
  'alicesmith@' || 'gmail.com',
  '[HIGH-04] Gmail/Googlemail canonicalization strips dots, +tags, and normalizes domain'
);
SELECT is(
  public.commerce_canonical_customer_email('Bob+tag@Example.COM'),
  'bob@example.com',
  '[HIGH-04] non-Gmail canonicalization preserves dots and strips +tags'
);

INSERT INTO public.clients (id, email) VALUES
  ('ab100000-0000-4000-8000-000000000001', 'promo.canonical@' || 'gmail.com'),
  ('ab100000-0000-4000-8000-000000000002', 'promocanonical+second@' || 'googlemail.com');
INSERT INTO public.promotions (
  id, code, name, trigger_type, discount_type, discount_value,
  applies_to_kind, stacking_rule, status, promotion_engine_version,
  benefit_lane, benefit_kind, benefit_value_bps
) VALUES (
  'ab200000-0000-4000-8000-000000000001', 'SEC:CANON10', 'Canon 10',
  'coupon_code', 'percentage', 10, 'order_total', 'exclusive', 'active',
  'promotion-engine.v2', 'product', 'percentage', 1000
);
INSERT INTO public.promotion_codes (
  id, code, name, scopes, valid_from, valid_to, status, revision,
  redemption_limit_global, redemption_limit_per_customer
) VALUES (
  'ab300000-0000-4000-8000-000000000001', 'SECCANON10', 'Sec Canon 10',
  ARRAY['one_time'], now() - interval '1 hour', now() + interval '1 day', 'active', 1, 10, 1
);
INSERT INTO public.promotion_code_bindings (promotion_code_id, promotion_id, lane)
VALUES ('ab300000-0000-4000-8000-000000000001', 'ab200000-0000-4000-8000-000000000001', 'product');
INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, status, total_cents, subtotal_cents, mode
) VALUES
  ('ab400000-0000-4000-8000-000000000001', 'ab100000-0000-4000-8000-000000000001', 'XTS', 'ZZ', 'draft', 1000, 1000, 'one_time'),
  ('ab400000-0000-4000-8000-000000000002', 'ab100000-0000-4000-8000-000000000002', 'XTS', 'ZZ', 'draft', 1000, 1000, 'one_time');

SELECT is(
  (private.commerce_promotion_code_claim_checked('ab300000-0000-4000-8000-000000000001', 'ab400000-0000-4000-8000-000000000001', 1))->>'status',
  'reserved',
  '[HIGH-04] first client claims promo code'
);
SELECT throws_ok(
  $$ SELECT private.commerce_promotion_code_claim_checked('ab300000-0000-4000-8000-000000000001', 'ab400000-0000-4000-8000-000000000002', 1) $$,
  '40001',
  'promotion_code_customer_limit_reached',
  '[HIGH-04] alias client sharing canonical email is blocked at per-customer limit'
);
SELECT is(
  public.commerce_promotion_codes_quote_candidates_v2(
    ARRAY['SECCANON10'], 'ab100000-0000-4000-8000-000000000002', 'one_time', 1000, now()
  )#>>'{codeRejections,0,reason}',
  'already_used',
  '[HIGH-04] quote_candidates_v2 marks alias client as already_used'
);

-- ===========================================================================
-- 5. [HIGH-02] Payment recovery method verification & cross-owner refusal
-- ===========================================================================
INSERT INTO public.clients (id, email) VALUES
  ('ac100000-0000-4000-8000-000000000001', 'rec-owner@example.invalid'),
  ('ac100000-0000-4000-8000-000000000002', 'rec-other@example.invalid');
INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('ac400000-0000-4000-8000-000000000001', 'sec-rec-prod', 'Sec Rec Prod', 'active');
INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, status, net_weight_g, kcal_per_unit)
VALUES ('ac500000-0000-4000-8000-000000000001', 'ac400000-0000-4000-8000-000000000001', 'SEC-REC-SKU', 'Sec Rec SKU', 'dog', 'active', 400, 350);

INSERT INTO public.subscriptions (
  id, client_id, cadence_days, currency, status, started_at, next_cycle_at, payment_method_ref, payment_method_kind
) VALUES
  ('ac200000-0000-4000-8000-000000000001', 'ac100000-0000-4000-8000-000000000001', 30, 'XTS', 'active', now() - interval '40 days', now() - interval '10 days', 'pm_old_valid', 'card'),
  ('ac200000-0000-4000-8000-000000000002', 'ac100000-0000-4000-8000-000000000002', 30, 'XTS', 'active', now() - interval '40 days', now() - interval '10 days', 'pm_foreign', 'card'),
  ('ac200000-0000-4000-8000-000000000003', 'ac100000-0000-4000-8000-000000000001', 30, 'XTS', 'active', now() - interval '40 days', now() - interval '10 days', NULL, NULL);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version) VALUES
  ('ac200000-0000-4000-8000-000000000001', 'ac500000-0000-4000-8000-000000000001', 1, 0, false, 1),
  ('ac200000-0000-4000-8000-000000000003', 'ac500000-0000-4000-8000-000000000001', 1, 0, false, 1);

INSERT INTO public.commerce_payment_method_refs (
  client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref, status, active, consent_snapshot
) VALUES
  ('ac100000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000001', 'card_rail', 'card', 'cus_1', 'pm_old_valid', 'active', true, '{}'::jsonb),
  ('ac100000-0000-4000-8000-000000000002', 'ac200000-0000-4000-8000-000000000002', 'card_rail', 'card', 'cus_2', 'pm_foreign', 'active', true, '{}'::jsonb),
  ('ac100000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000003', 'card_rail', 'card', 'cus_3', 'pm_revoked', 'revoked', false, '{}'::jsonb);

INSERT INTO public.subscription_cycles (id, subscription_id, cycle_number, scheduled_at, status, engine_idempotency_key, retry_attempt) VALUES
  ('ac300000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000001', 1, now() - interval '10 days', 'payment_failed', 'sec-rec-exp', 4),
  ('ac300000-0000-4000-8000-000000000003', 'ac200000-0000-4000-8000-000000000003', 1, now() - interval '10 days', 'payment_failed', 'sec-rec-open', 1);

INSERT INTO public.commerce_orders (
  id, client_id, currency, region_code, size_constraint, status, total_cents, subtotal_cents, mode, subscription_id, subscription_cycle_id
) VALUES
  ('ac700000-0000-4000-8000-000000000001', 'ac100000-0000-4000-8000-000000000001', 'XTS', 'ZZ', '{"kind":"units","value":30}'::jsonb, 'pending_payment', 2680, 2680, 'subscription_cycle', 'ac200000-0000-4000-8000-000000000001', 'ac300000-0000-4000-8000-000000000001'),
  ('ac700000-0000-4000-8000-000000000003', 'ac100000-0000-4000-8000-000000000001', 'XTS', 'ZZ', '{"kind":"units","value":30}'::jsonb, 'pending_payment', 2680, 2680, 'subscription_cycle', 'ac200000-0000-4000-8000-000000000003', 'ac300000-0000-4000-8000-000000000003');

CREATE TEMP TABLE _sec_rec_intents AS
SELECT
  (public.commerce_payment_control_create_intent('sec-rec-pi-exp', 'subscription_cycle', 'ac700000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000001', 'ac300000-0000-4000-8000-000000000001', 2680, 'XTS', '{}'::jsonb) #>> '{paymentIntent,id}')::uuid AS exp_pi,
  (public.commerce_payment_control_create_intent('sec-rec-pi-open', 'subscription_cycle', 'ac700000-0000-4000-8000-000000000003', 'ac200000-0000-4000-8000-000000000003', 'ac300000-0000-4000-8000-000000000003', 2680, 'XTS', '{}'::jsonb) #>> '{paymentIntent,id}')::uuid AS open_pi;

INSERT INTO public.subscription_dunning_cases (id, subscription_id, cycle_id, order_id, payment_intent_id, client_id, retry_attempt, status, opened_at, expired_at) VALUES
  ('ac600000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000001', 'ac300000-0000-4000-8000-000000000001', 'ac700000-0000-4000-8000-000000000001', (SELECT exp_pi FROM _sec_rec_intents), 'ac100000-0000-4000-8000-000000000001', 4, 'expired', now() - interval '15 days', now() - interval '1 day'),
  ('ac600000-0000-4000-8000-000000000003', 'ac200000-0000-4000-8000-000000000003', 'ac300000-0000-4000-8000-000000000003', 'ac700000-0000-4000-8000-000000000003', (SELECT open_pi FROM _sec_rec_intents), 'ac100000-0000-4000-8000-000000000001', 1, 'open', now() - interval '1 day', NULL);

UPDATE public.subscriptions SET status = 'paused' WHERE id = 'ac200000-0000-4000-8000-000000000001';

INSERT INTO public.subscription_payment_recovery_tokens (case_id, subscription_id, client_id, cycle_id, token_hash, purpose, expires_at) VALUES
  ('ac600000-0000-4000-8000-000000000001', 'ac200000-0000-4000-8000-000000000001', 'ac100000-0000-4000-8000-000000000001', 'ac300000-0000-4000-8000-000000000001', encode(sha256(convert_to('SEC-REC-RESUME-TOKEN', 'UTF8')), 'hex'), 'resume_subscription', now() + interval '7 days'),
  ('ac600000-0000-4000-8000-000000000003', 'ac200000-0000-4000-8000-000000000003', 'ac100000-0000-4000-8000-000000000001', 'ac300000-0000-4000-8000-000000000003', encode(sha256(convert_to('SEC-REC-REPAIR-TOKEN', 'UTF8')), 'hex'), 'repair_payment', now() + interval '7 days');

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request('sec-rec-bogus-resume', 'SEC-REC-RESUME-TOKEN', 'pm_nonexistent', 'card', now()) $$,
  '22023',
  'subscription_resume_after_expired_method_not_chargeable',
  '[HIGH-02] expired resume refuses non-existent p_payment_method_ref even when another active method exists'
);
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request('sec-rec-foreign-repair', 'SEC-REC-REPAIR-TOKEN', 'pm_foreign', 'card', now()) $$,
  '22023',
  'subscription_resume_after_expired_method_not_chargeable',
  '[HIGH-02] open repair refuses cross-owner p_payment_method_ref'
);
SELECT throws_ok(
  $$ SELECT public.subscription_record_payment_recovery_request('sec-rec-revoked-repair', 'SEC-REC-REPAIR-TOKEN', 'pm_revoked', 'card', now()) $$,
  '22023',
  'subscription_resume_after_expired_method_not_chargeable',
  '[HIGH-02] open repair refuses already-revoked p_payment_method_ref'
);
SELECT is(
  public.subscription_record_payment_recovery_request('sec-rec-valid-resume', 'SEC-REC-RESUME-TOKEN', 'pm_old_valid', 'bogus_kind', now())#>>'{subscriptionPaymentRecovery,nextAction}',
  'resume_subscription',
  '[HIGH-02] expired resume accepts matching verified method'
);
RESET ROLE;
SELECT is(
  (SELECT payment_method_kind FROM public.subscriptions WHERE id = 'ac200000-0000-4000-8000-000000000001'),
  'card',
  '[HIGH-02] subscription payment_method_kind uses verified method_kind from commerce_payment_method_refs'
);

-- ===========================================================================
-- 6. [MED-07] customer_account_events column-level SELECT + unique index
-- ===========================================================================
SELECT ok(
  NOT has_table_privilege('authenticated', 'public.customer_account_events', 'INSERT')
  AND NOT has_table_privilege('authenticated', 'public.customer_account_events', 'SELECT')
  AND NOT has_column_privilege('authenticated', 'public.customer_account_events', 'payload', 'SELECT')
  AND has_column_privilege('authenticated', 'public.customer_account_events', 'id', 'SELECT')
  AND has_column_privilege('authenticated', 'public.customer_account_events', 'client_id', 'SELECT')
  AND has_column_privilege('authenticated', 'public.customer_account_events', 'event_type', 'SELECT'),
  '[MED-07] authenticated lacks INSERT and payload SELECT on customer_account_events, keeps non-payload column SELECT'
);
SELECT is(
  (SELECT count(*)::integer FROM pg_policies WHERE schemaname = 'public' AND tablename = 'customer_account_events' AND policyname = 'customer_insert_own_account_events'),
  0,
  '[MED-07] customer_insert_own_account_events policy is dropped'
);
INSERT INTO public.customer_account_events (client_id, event_type, entity_type, payload)
VALUES ('ac100000-0000-4000-8000-000000000001', 'customer.invoice_correction_requested', 'accounting_invoice', '{"idempotencyKey":"idem-dup-1"}'::jsonb);
SELECT throws_ok(
  $$ INSERT INTO public.customer_account_events (client_id, event_type, entity_type, payload)
     VALUES ('ac100000-0000-4000-8000-000000000001', 'customer.invoice_correction_requested', 'accounting_invoice', '{"idempotencyKey":"idem-dup-1"}'::jsonb) $$,
  '23505',
  NULL,
  '[MED-07] duplicate (client_id, event_type, idempotencyKey) is rejected by unique partial index'
);

-- ===========================================================================
-- 7. [MED-08] PUBLIC & openlup_mcp_reader revocations
-- ===========================================================================
SELECT ok(
  NOT has_function_privilege('anon', 'public.submit_package_ratings_by_hash(text,smallint,smallint,smallint)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.submit_package_ratings_by_hash(text,smallint,smallint,smallint)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.submit_package_ratings_by_hash(text,smallint,smallint,smallint,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.get_feedback_by_hash(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.catalog_publication_require_human_admin()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.catalog_publication_require_human_admin()', 'EXECUTE'),
  '[MED-08] legacy feedback/catalog routines are revoked from PUBLIC/anon/authenticated'
);
SELECT is(
  (
    SELECT count(*)::integer
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
     WHERE p.oid IN (
       'public.submit_package_ratings_by_hash(text,smallint,smallint,smallint)'::regprocedure,
       'public.submit_package_ratings_by_hash(text,smallint,smallint,smallint,text)'::regprocedure,
       'public.get_feedback_by_hash(text)'::regprocedure,
       'public.catalog_publication_require_human_admin()'::regprocedure
     )
       AND acl.grantee = 0
       AND acl.privilege_type = 'EXECUTE'
  ),
  0,
  '[MED-08] PUBLIC has zero EXECUTE grants on legacy feedback/catalog routines'
);

-- ===========================================================================
-- 8. [MED-12] identity_find_auth_user_by_email
-- ===========================================================================
INSERT INTO auth.users (id, email)
VALUES ('ad000000-0000-4000-8000-000000000001', 'Lookup.User@Example.Invalid');
SELECT ok(
  has_function_privilege('service_role', 'public.identity_find_auth_user_by_email(text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.identity_find_auth_user_by_email(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.identity_find_auth_user_by_email(text)', 'EXECUTE'),
  '[MED-12] identity_find_auth_user_by_email is service_role only'
);
SET LOCAL ROLE service_role;
SELECT results_eq(
  $$ SELECT id, email FROM public.identity_find_auth_user_by_email('  lookup.user@example.invalid  ') $$,
  $$ VALUES ('ad000000-0000-4000-8000-000000000001'::uuid, 'Lookup.User@Example.Invalid'::text) $$,
  '[MED-12] identity_find_auth_user_by_email matches case-insensitively and trimmed'
);
SELECT is(
  (SELECT count(*)::integer FROM public.identity_find_auth_user_by_email('missing@example.invalid')),
  0,
  '[MED-12] identity_find_auth_user_by_email returns empty for missing email'
);
RESET ROLE;

-- ===========================================================================
-- 9. [HARD-01] admin_users anon revoke + admin-role RLS on legacy tables
-- ===========================================================================
SELECT ok(
  NOT has_table_privilege('anon', 'public.admin_users', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.admin_users', 'INSERT'),
  '[HARD-01] anon cannot SELECT or INSERT admin_users'
);

INSERT INTO auth.users (id, email) VALUES
  ('ae000000-0000-4000-8000-000000000001', 'dist-actor@example.invalid'),
  ('ae000000-0000-4000-8000-000000000002', 'admin-actor@example.invalid');
INSERT INTO public.admin_users (id, email, role, membership_state) VALUES
  ('ae000000-0000-4000-8000-000000000001', 'dist-actor@example.invalid', 'distributor', 'active'),
  ('ae000000-0000-4000-8000-000000000002', 'admin-actor@example.invalid', 'admin', 'active');

SELECT is(
  (
    SELECT count(*)::integer
      FROM pg_policies
     WHERE schemaname = 'public'
       AND (tablename, policyname) IN (
         ('testers', 'admin_full_access'),
         ('waitlist', 'admin_select_waitlist'),
         ('waitlist', 'admin_delete_waitlist'),
         ('b2b_inquiries', 'admin_select_b2b_inquiries'),
         ('b2b_inquiries', 'admin_update_b2b_inquiries'),
         ('email_webhook_attempts', 'admin_select_email_webhook_attempts'),
         ('pet_personalizer_events', 'admin_select_pet_personalizer_events')
       )
       AND qual LIKE '%is_human_admin_user()%'
       AND roles = ARRAY['authenticated']::name[]
  ),
  7,
  '[HARD-01] all seven legacy admin policies enforce public.is_human_admin_user() for authenticated'
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"ae000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT is(
  public.is_admin_user(),
  false,
  '[HARD-01] non-admin distributor fails public.is_admin_user()'
);

SELECT set_config('request.jwt.claims', '{"sub":"ae000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT is(
  public.is_admin_user(),
  true,
  '[HARD-01] active admin passes public.is_admin_user()'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
