-- pgTAP: Managed SQL Wave 2B
--   1. Admin role & is_admin_user() / membership RPC hardening.
--   2. openlup_mcp_reader least-privilege hardening (default privileges & PII revocations).
--   3. commerce_configurator_persist_intent response scrubbing (clientMatchReason).
--   4. Saved addresses delete & pets.removed_at / delete subscription guards.
--   5. public_record_checkout_attempt global rate cap + unpaid reservation ceiling.

BEGIN;
SELECT no_plan();

-- ===========================================================================
-- 1. Admin role & is_admin_user() / membership RPC hardening
-- ===========================================================================

INSERT INTO auth.users (id, email) VALUES
  ('f2b00000-0000-4000-8000-000000000001', 'wave2b-admin1@example.invalid'),
  ('f2b00000-0000-4000-8000-000000000002', 'wave2b-admin2@example.invalid'),
  ('f2b00000-0000-4000-8000-000000000003', 'wave2b-dist@example.invalid'),
  ('f2b00000-0000-4000-8000-000000000004', 'wave2b-machine@example.invalid'),
  ('f2b00000-0000-4000-8000-000000000005', 'wave2b-revoked@example.invalid');

INSERT INTO public.admin_users (id, email, role, is_machine_actor, membership_state) VALUES
  ('f2b00000-0000-4000-8000-000000000001', 'wave2b-admin1@example.invalid', 'admin', false, 'active'),
  ('f2b00000-0000-4000-8000-000000000002', 'wave2b-admin2@example.invalid', 'admin', false, 'active'),
  ('f2b00000-0000-4000-8000-000000000003', 'wave2b-dist@example.invalid', 'distributor', false, 'active'),
  ('f2b00000-0000-4000-8000-000000000004', 'wave2b-machine@example.invalid', 'admin', true, 'active'),
  ('f2b00000-0000-4000-8000-000000000005', 'wave2b-revoked@example.invalid', 'admin', false, 'active');

SET LOCAL app.admin_membership_revoke = 'true';
UPDATE public.admin_users
   SET membership_state = 'revoked',
       membership_revoked_at = now(),
       membership_revoked_by = 'f2b00000-0000-4000-8000-000000000001',
       membership_revocation_reason = 'wave2b test revocation'
 WHERE id = 'f2b00000-0000-4000-8000-000000000005';
RESET app.admin_membership_revoke;

-- Active human admin succeeds
SELECT set_config('request.jwt.claims', '{"sub":"f2b00000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.is_admin_user(), true, 'active human admin passes is_admin_user()');
SELECT is(public.is_human_admin_user(), true, 'active human admin passes is_human_admin_user()');

SELECT throws_ok(
  $$ SELECT public.admin_update_admin_user_role('f2b00000-0000-4000-8000-000000000002', NULL) $$,
  '22023', 'invalid_role',
  'admin_update_admin_user_role rejects NULL role instead of bypassing check'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_admin_user_role(NULL, 'admin') $$,
  '22023', 'target_required',
  'admin_update_admin_user_role rejects NULL target'
);
RESET ROLE;

SAVEPOINT missing_admin_role;
UPDATE public.admin_users SET role = NULL WHERE id = 'f2b00000-0000-4000-8000-000000000002';
SELECT set_config('request.jwt.claims', '{"sub":"f2b00000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.is_human_admin_user(), false, 'active human membership without an explicit admin role is insufficient');
ROLLBACK TO SAVEPOINT missing_admin_role;

-- Machine actor keeps is_admin_user() compatibility but cannot invoke human membership RPCs
SELECT set_config('request.jwt.claims', '{"sub":"f2b00000-0000-4000-8000-000000000004","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.is_admin_user(), true, 'machine admin retains is_admin_user() compatibility');
SELECT is(public.is_human_admin_user(), false, 'machine admin fails is_human_admin_user()');
SELECT throws_ok(
  $$ SELECT public.admin_revoke_admin_user('f2b00000-0000-4000-8000-000000000002', 'machine attempt') $$,
  '42501', 'forbidden',
  'machine admin cannot call admin_revoke_admin_user'
);
SELECT throws_ok(
  $$ SELECT public.admin_update_admin_user_role('f2b00000-0000-4000-8000-000000000002', 'distributor') $$,
  '42501', 'forbidden',
  'machine admin cannot call admin_update_admin_user_role'
);
RESET ROLE;

-- Revoked admin & distributor fail both helpers and membership RPCs
SELECT set_config('request.jwt.claims', '{"sub":"f2b00000-0000-4000-8000-000000000005","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.is_admin_user(), false, 'revoked admin fails is_admin_user()');
SELECT is(public.is_human_admin_user(), false, 'revoked admin fails is_human_admin_user()');
SELECT throws_ok(
  $$ SELECT public.admin_update_admin_user_role('f2b00000-0000-4000-8000-000000000002', 'distributor') $$,
  '42501', 'forbidden',
  'revoked admin cannot call admin_update_admin_user_role'
);
RESET ROLE;

SELECT set_config('request.jwt.claims', '{"sub":"f2b00000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(public.is_admin_user(), false, 'distributor fails is_admin_user()');
SELECT throws_ok(
  $$ SELECT public.admin_revoke_admin_user('f2b00000-0000-4000-8000-000000000002', 'dist attempt') $$,
  '42501', 'forbidden',
  'distributor cannot call admin_revoke_admin_user'
);
RESET ROLE;

-- ===========================================================================
-- 2. openlup_mcp_reader least-privilege hardening
-- ===========================================================================

SELECT is(
  (
    SELECT string_agg(entry.grantee::regrole::text || ':' || entry.privilege_type, ', ')
      FROM pg_default_acl AS acl
      JOIN pg_namespace AS ns ON ns.oid = acl.defaclnamespace
      CROSS JOIN LATERAL aclexplode(acl.defaclacl) AS entry
     WHERE ns.nspname = 'public'
       AND acl.defaclobjtype = 'r'
       AND pg_get_userbyid(acl.defaclrole) = 'postgres'
       AND entry.grantee::regrole::text = 'openlup_mcp_reader'
  ),
  NULL,
  'default public table privileges no longer grant SELECT to openlup_mcp_reader'
);

CREATE TABLE public.wave2b_mcp_default_probe (id integer);
SELECT ok(
  NOT has_table_privilege('openlup_mcp_reader', 'public.wave2b_mcp_default_probe', 'SELECT'),
  'a newly created public table does not grant SELECT to openlup_mcp_reader'
);
DROP TABLE public.wave2b_mcp_default_probe;

SELECT is(
  (
    SELECT string_agg(rel_name, ', ' ORDER BY rel_name)
      FROM unnest(ARRAY[
        'public.addresses',
        'public.admin_audit_events',
        'public.admin_magic_link_attempts',
        'public.admin_users',
        'public.b2b_inquiries',
        'public.clients',
        'public.commerce_checkout_recovery_tokens',
        'public.commerce_idempotency_keys',
        'public.commerce_order_feedback',
        'public.commerce_orders',
        'public.commerce_payment_method_ref_tombstones',
        'public.commerce_payment_method_refs',
        'public.commerce_payments',
        'public.customer_account_events',
        'public.customer_magic_link_attempts',
        'public.customer_orderer_profiles',
        'public.email_sends',
        'public.feedback',
        'public.outbox_events',
        'public.pets',
        'public.public_checkout_attempts',
        'public.subscription_payment_recovery_tokens',
        'public.subscriptions',
        'public.testers',
        'public.waitlist'
      ]) AS rel_name
     WHERE has_table_privilege('openlup_mcp_reader', rel_name, 'SELECT')
  ),
  NULL,
  'openlup_mcp_reader has no SELECT privilege on sensitive PII, auth, token, payment, or order tables'
);

SELECT is(
  (
    SELECT count(*)::integer
      FROM pg_policies
     WHERE schemaname = 'public'
       AND policyname = 'openlup_mcp_reader_select'
       AND tablename IN (
         'addresses', 'admin_audit_events', 'admin_users', 'clients',
         'commerce_orders', 'commerce_payments', 'commerce_payment_method_refs',
         'customer_orderer_profiles', 'email_sends', 'outbox_events',
         'pets', 'subscriptions', 'testers', 'waitlist'
       )
  ),
  0,
  'openlup_mcp_reader_select policies are dropped on sensitive tables'
);

SELECT is(
  (
    SELECT string_agg(rel_name, ', ' ORDER BY rel_name)
      FROM unnest(ARRAY[
        'public.catalog_products',
        'public.catalog_skus',
        'public.catalog_prices',
        'public.catalog_bundles',
        'public.catalog_bundle_components',
        'public.catalog_bundle_prices',
        'public.catalog_sku_eans',
        'public.subscription_retention_outcomes'
      ]) AS rel_name
     WHERE NOT has_table_privilege('openlup_mcp_reader', rel_name, 'SELECT')
  ),
  NULL,
  'openlup_mcp_reader retains SELECT on intentionally readable catalog and retention outcome relations'
);

-- ===========================================================================
-- 3. commerce_configurator_persist_intent response scrubbing
-- ===========================================================================

CREATE TEMP TABLE _wave2b_intent (payload jsonb NOT NULL);
INSERT INTO _wave2b_intent VALUES (
  '{"version":"commerce.checkout_command.v1","idempotencyKey":"wave2b-intent-scrub-001",
    "mode":"one_time","customer":{"firstName":"Sam","lastName":"Buyer","email":"wave2b-scrub@example.invalid"},
    "shippingAddress":{"street":"Example 1","postalCode":"12345","city":"Example","country":"ZZ"}}'::jsonb
);
GRANT SELECT ON _wave2b_intent TO service_role;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _wave2b_intent_first AS
  SELECT public.commerce_configurator_persist_intent(payload) AS body FROM _wave2b_intent;
CREATE TEMP TABLE _wave2b_intent_replay AS
  SELECT public.commerce_configurator_persist_intent(payload) AS body FROM _wave2b_intent;
RESET ROLE;

SELECT ok(
  NOT ((SELECT body FROM _wave2b_intent_first) ? 'clientMatchReason'),
  'fresh commerce_configurator_persist_intent response omits clientMatchReason'
);
SELECT ok(
  NOT ((SELECT response_payload FROM public.commerce_idempotency_keys
         WHERE scope = 'commerce_configurator_intent' AND idempotency_key = 'wave2b-intent-scrub-001') ? 'clientMatchReason'),
  'stored commerce_idempotency_keys.response_payload omits clientMatchReason'
);
SELECT ok(
  (SELECT (body->>'replayed')::boolean FROM _wave2b_intent_replay)
  AND NOT ((SELECT body FROM _wave2b_intent_replay) ? 'clientMatchReason'),
  'replayed commerce_configurator_persist_intent response omits clientMatchReason'
);

-- Pre-existing row containing clientMatchReason must also be stripped on replay
UPDATE public.commerce_idempotency_keys
   SET response_payload = response_payload || '{"clientMatchReason":"client_match_exact_email"}'::jsonb
 WHERE scope = 'commerce_configurator_intent'
   AND idempotency_key = 'wave2b-intent-scrub-001';

SET LOCAL ROLE service_role;
SELECT ok(
  NOT (public.commerce_configurator_persist_intent((SELECT payload FROM _wave2b_intent)) ? 'clientMatchReason'),
  'pre-existing stored clientMatchReason is stripped on persist replay'
);
SELECT ok(
  NOT ((SELECT response_payload FROM public.commerce_configurator_read_completed_intent('wave2b-intent-scrub-001', NULL)) ? 'clientMatchReason'),
  'pre-existing stored clientMatchReason is stripped by read_completed_intent'
);
SELECT ok(
  NOT (public.commerce_configurator_replay_checkout_command((SELECT payload FROM _wave2b_intent)) ? 'clientMatchReason'),
  'pre-existing stored clientMatchReason is stripped by replay_checkout_command'
);
RESET ROLE;

-- ===========================================================================
-- 4. Saved addresses delete & pets.removed_at / delete subscription guards
-- ===========================================================================

INSERT INTO auth.users (id, email) VALUES
  ('f2b10000-0000-4000-8000-000000000001', 'wave2b-customer@example.invalid');
INSERT INTO public.clients (id, auth_user_id, email) VALUES
  ('f2b10000-0000-4000-8000-000000000002', 'f2b10000-0000-4000-8000-000000000001', 'wave2b-customer@example.invalid');

INSERT INTO public.addresses (id, client_id, kind, line1, city, postal_code, country) VALUES
  ('f2b11000-0000-4000-8000-000000000001', 'f2b10000-0000-4000-8000-000000000002', 'shipping', 'Ship St 1', 'Example', '12345', 'ZZ'),
  ('f2b11000-0000-4000-8000-000000000002', 'f2b10000-0000-4000-8000-000000000002', 'billing', 'Bill St 1', 'Example', '12345', 'ZZ'),
  ('f2b11000-0000-4000-8000-000000000003', 'f2b10000-0000-4000-8000-000000000002', 'both', 'Old St 1', 'Example', '12345', 'ZZ');

INSERT INTO public.pets (id, client_id, pet_type, name, weight_kg) VALUES
  ('f2b12000-0000-4000-8000-000000000001', 'f2b10000-0000-4000-8000-000000000002', 'dog', 'ActivePet', 12.5),
  ('f2b12000-0000-4000-8000-000000000002', 'f2b10000-0000-4000-8000-000000000002', 'dog', 'PausedPet', 8.0),
  ('f2b12000-0000-4000-8000-000000000003', 'f2b10000-0000-4000-8000-000000000002', 'cat', 'DormantPet', 4.5);

INSERT INTO public.subscriptions (
  id, client_id, pet_id, cadence_days, currency, status, shipping_address_id, billing_address_id
) VALUES
  ('f2b13000-0000-4000-8000-000000000001', 'f2b10000-0000-4000-8000-000000000002', 'f2b12000-0000-4000-8000-000000000001', 28, 'XTS', 'active', 'f2b11000-0000-4000-8000-000000000001', 'f2b11000-0000-4000-8000-000000000002'),
  ('f2b13000-0000-4000-8000-000000000002', 'f2b10000-0000-4000-8000-000000000002', 'f2b12000-0000-4000-8000-000000000002', 28, 'XTS', 'paused', 'f2b11000-0000-4000-8000-000000000001', NULL),
  ('f2b13000-0000-4000-8000-000000000003', 'f2b10000-0000-4000-8000-000000000002', 'f2b12000-0000-4000-8000-000000000003', 28, 'XTS', 'cancelled', 'f2b11000-0000-4000-8000-000000000003', 'f2b11000-0000-4000-8000-000000000003');

-- Customer authenticated session cannot delete in-use address or soft-delete in-use pet
SELECT set_config('request.jwt.claims', '{"sub":"f2b10000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$ DELETE FROM public.addresses WHERE id = 'f2b11000-0000-4000-8000-000000000001' $$,
  '23514', 'customer_saved_address_in_use',
  'blocks deleting shipping address referenced by active/paused subscription'
);
SELECT throws_ok(
  $$ DELETE FROM public.addresses WHERE id = 'f2b11000-0000-4000-8000-000000000002' $$,
  '23514', 'customer_saved_address_in_use',
  'blocks deleting billing address referenced by active subscription'
);
SELECT lives_ok(
  $$ DELETE FROM public.addresses WHERE id = 'f2b11000-0000-4000-8000-000000000003' $$,
  'allows deleting address referenced only by cancelled subscription'
);

RESET ROLE;

-- Pet updates execute under service/owner authority (authenticated intentionally lacks SELECT on pets)
SELECT throws_ok(
  $$ UPDATE public.pets SET removed_at = now() WHERE id = 'f2b12000-0000-4000-8000-000000000001' $$,
  '23514', 'customer_pet_in_use',
  'blocks soft-deleting pet referenced by active subscription'
);
SELECT throws_ok(
  $$ UPDATE public.pets SET removed_at = now() WHERE id = 'f2b12000-0000-4000-8000-000000000002' $$,
  '23514', 'customer_pet_in_use',
  'blocks soft-deleting pet referenced by paused subscription'
);
SELECT lives_ok(
  $$ UPDATE public.pets SET weight_kg = 13.0 WHERE id = 'f2b12000-0000-4000-8000-000000000001' $$,
  'allows non-removal profile updates on pet referenced by active subscription'
);
SELECT lives_ok(
  $$ UPDATE public.pets SET removed_at = now() WHERE id = 'f2b12000-0000-4000-8000-000000000003' $$,
  'allows soft-deleting pet referenced only by cancelled subscription'
);

SELECT throws_ok(
  $$ DELETE FROM public.pets WHERE id = 'f2b12000-0000-4000-8000-000000000001' $$,
  '23514', 'customer_pet_in_use',
  'blocks hard-deleting pet referenced by active subscription'
);
SELECT lives_ok(
  $$ DELETE FROM public.pets WHERE id = 'f2b12000-0000-4000-8000-000000000003' $$,
  'allows hard-deleting pet referenced only by cancelled subscription'
);

-- ===========================================================================
-- 5. public_record_checkout_attempt global rate cap + unpaid reservation ceiling
-- ===========================================================================

-- First verify unpaid reservation ceiling (100 distinct unpaid draft/pending_payment orders)
INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('f2b20000-0000-4000-8000-000000000001', 'wave2b-cap-prod', 'Wave 2B Cap Prod', 'active');
INSERT INTO public.catalog_skus (id, product_id, sku, title, pet_type, status, net_weight_g, kcal_per_unit)
VALUES ('f2b20000-0000-4000-8000-000000000002', 'f2b20000-0000-4000-8000-000000000001', 'WAVE2B-CAP-SKU', 'Wave 2B Cap SKU', 'other', 'active', 400, 350);
INSERT INTO public.inventory_locations (id, code, display_name, kind, status, region, fulfillable)
VALUES ('f2b20000-0000-4000-8000-000000000003', 'wave2b-loc', 'Wave 2B Loc', 'internal_warehouse', 'active', 'ZZ', true);

INSERT INTO public.commerce_orders (id, client_id, currency, region_code, status, total_cents, subtotal_cents, mode)
SELECT
  md5('wave2b-unpaid-order-' || n)::uuid,
  'f2b10000-0000-4000-8000-000000000002',
  'XTS', 'ZZ', 'pending_payment', 1000, 1000, 'one_time'
FROM generate_series(1, 100) AS n;

INSERT INTO public.inventory_reservations (
  idempotency_key, order_id, sku_id, location_id, quantity, status, kind, expires_at
)
SELECT
  'wave2b-res-' || n,
  md5('wave2b-unpaid-order-' || n)::uuid,
  'f2b20000-0000-4000-8000-000000000002',
  'f2b20000-0000-4000-8000-000000000003',
  1, 'reserved', 'checkout_payment_window', now() + interval '30 minutes'
FROM generate_series(1, 100) AS n;

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$ SELECT allowed, reason FROM public.public_record_checkout_attempt(
       encode(sha256('wave2b-ip-cap-1'), 'hex'),
       encode(sha256('wave2b-email-cap-1'), 'hex'),
       encode(sha256('wave2b-attempt-cap-1'), 'hex'),
       60, 10, 5
     ) $$,
  $$ VALUES (false, 'ip_quota'::text) $$,
  'unpaid checkout reservation ceiling rejects fresh unauthenticated attempts when 100 unpaid orders hold stock'
);
RESET ROLE;

-- Expiring/settling one reservation re-opens capacity
UPDATE public.inventory_reservations
   SET expires_at = now() - interval '1 second'
 WHERE idempotency_key = 'wave2b-res-1';

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$ SELECT allowed, reason FROM public.public_record_checkout_attempt(
       encode(sha256('wave2b-ip-cap-2'), 'hex'),
       encode(sha256('wave2b-email-cap-2'), 'hex'),
       encode(sha256('wave2b-attempt-cap-2'), 'hex'),
       60, 10, 5
     ) $$,
  $$ VALUES (true, NULL::text) $$,
  'once an unpaid hold expires below ceiling, fresh attempts are admitted again'
);
RESET ROLE;

-- Clean reservations so we test the global rotating-key rate-limit bucket cleanly
UPDATE public.inventory_reservations
   SET status = 'released', released_at = now()
 WHERE idempotency_key LIKE 'wave2b-res-%';

INSERT INTO public.public_checkout_attempts (ip_hash, email_hash, attempt_identity_hash, created_at)
SELECT
  encode(sha256(convert_to('wave2b-rot-ip-' || n, 'UTF8')), 'hex'),
  encode(sha256(convert_to('wave2b-rot-email-' || n, 'UTF8')), 'hex'),
  encode(sha256(convert_to('wave2b-rot-id-' || n, 'UTF8')), 'hex'),
  now()
FROM generate_series(1, 249) AS n;

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$ SELECT allowed, reason FROM public.public_record_checkout_attempt(
       encode(sha256('wave2b-ip-global-final'), 'hex'),
       encode(sha256('wave2b-email-global-final'), 'hex'),
       encode(sha256('wave2b-attempt-global-final'), 'hex'),
       60, 10, 5
     ) $$,
  $$ VALUES (false, 'ip_quota'::text) $$,
  'global rate-limit bucket denies rotated IP/email attempts once window total reaches 250'
);

SELECT results_eq(
  $$ SELECT allowed, reason FROM public.public_record_checkout_attempt(
       encode(sha256('wave2b-ip-other'), 'hex'),
       encode(sha256('wave2b-email-other'), 'hex'),
       encode(sha256('wave2b-attempt-cap-2'), 'hex'),
       60, 10, 5
     ) $$,
  $$ VALUES (true, NULL::text) $$,
  'previously admitted exact attempt still replays when global cap is reached'
);
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
