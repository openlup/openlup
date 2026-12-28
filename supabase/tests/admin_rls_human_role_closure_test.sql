-- pgTAP: all non-catalog admin RLS policies require an active human admin role,
-- blocking machine actors, distributors, revoked accounts, and excess addresses privileges.

BEGIN;
SELECT plan(33);

-- 1. Whole-catalog policy invariants across public schema.
SELECT is(
  (SELECT count(*)::integer
     FROM pg_policies
    WHERE schemaname = 'public'
      AND policyname LIKE 'admin%'
      AND tablename NOT IN ('catalog_prices', 'catalog_products', 'catalog_skus', 'admin_users')
      AND (
        (cmd IN ('SELECT', 'UPDATE', 'DELETE', 'ALL') AND coalesce(qual, '') !~ 'is_human_admin_user\(\)')
        OR (cmd IN ('INSERT', 'UPDATE', 'ALL') AND coalesce(with_check, '') !~ 'is_human_admin_user\(\)')
      )),
  0,
  'every non-catalog admin policy requires public.is_human_admin_user()'
);

SELECT is(
  (SELECT count(*)::integer
     FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename <> 'admin_users'
      AND (coalesce(qual, '') ~ 'admin_users' OR coalesce(with_check, '') ~ 'admin_users')),
  0,
  'no policy outside admin_users retains an inline admin_users membership subquery'
);

SELECT is(
  (SELECT count(*)::integer
     FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'admin_users'
      AND policyname = 'admin_select_admin_users'
      AND coalesce(qual, '') ~ 'is_human_admin_user\(\)'),
  1,
  'admin_select_admin_users restricts cross-admin roster reads to human admins'
);

-- 2. public.addresses privilege hardening for authenticated role.
SELECT ok(has_table_privilege('authenticated', 'public.addresses', 'SELECT'), 'authenticated retains SELECT on addresses');
SELECT ok(has_table_privilege('authenticated', 'public.addresses', 'INSERT'), 'authenticated retains INSERT on addresses');
SELECT ok(has_table_privilege('authenticated', 'public.addresses', 'UPDATE'), 'authenticated retains UPDATE on addresses');
SELECT ok(has_table_privilege('authenticated', 'public.addresses', 'DELETE'), 'authenticated retains DELETE on addresses');
SELECT ok(NOT has_table_privilege('authenticated', 'public.addresses', 'TRUNCATE'), 'authenticated has no TRUNCATE on addresses');
SELECT ok(NOT has_table_privilege('authenticated', 'public.addresses', 'REFERENCES'), 'authenticated has no REFERENCES on addresses');
SELECT ok(NOT has_table_privilege('authenticated', 'public.addresses', 'TRIGGER'), 'authenticated has no TRIGGER on addresses');

-- 3. Execute privileges on public.is_human_admin_user().
SELECT ok(has_function_privilege('authenticated', 'public.is_human_admin_user()', 'EXECUTE'), 'authenticated can invoke is_human_admin_user');
SELECT ok(has_function_privilege('service_role', 'public.is_human_admin_user()', 'EXECUTE'), 'service_role can invoke is_human_admin_user');
SELECT ok(NOT has_function_privilege('anon', 'public.is_human_admin_user()', 'EXECUTE'), 'anon cannot invoke is_human_admin_user');

-- 4. Fixture setup covering all actor archetypes plus audit/roster/notification rows.
INSERT INTO auth.users (id, email) VALUES
  ('ad100000-0000-4000-8000-000000000001', 'human-admin@example.invalid'),
  ('ad100000-0000-4000-8000-000000000002', 'legacy-null-role@example.invalid'),
  ('ad100000-0000-4000-8000-000000000003', 'dist-role@example.invalid'),
  ('ad100000-0000-4000-8000-000000000004', 'machine-admin@example.invalid'),
  ('ad100000-0000-4000-8000-000000000005', 'revoked-admin@example.invalid'),
  ('ad100000-0000-4000-8000-000000000006', 'plain-customer@example.invalid');

INSERT INTO public.admin_users (
  id, email, role, is_machine_actor, membership_state, membership_revoked_at, membership_revoked_by
) VALUES
  ('ad100000-0000-4000-8000-000000000001', 'human-admin@example.invalid', 'admin', false, 'active', NULL, NULL),
  ('ad100000-0000-4000-8000-000000000002', 'legacy-null-role@example.invalid', NULL, false, 'active', NULL, NULL),
  ('ad100000-0000-4000-8000-000000000003', 'dist-role@example.invalid', 'distributor', false, 'active', NULL, NULL),
  ('ad100000-0000-4000-8000-000000000004', 'machine-admin@example.invalid', 'admin', true, 'active', NULL, NULL),
  ('ad100000-0000-4000-8000-000000000005', 'revoked-admin@example.invalid', 'admin', false, 'revoked', now() - interval '1 hour', 'ad100000-0000-4000-8000-000000000001');

INSERT INTO public.admin_audit_events (
  id, actor_admin_id, actor_email, action, target_email
) VALUES (
  'ad200000-0000-4000-8000-000000000001',
  'ad100000-0000-4000-8000-000000000001',
  'human-admin@example.invalid',
  'role_change',
  'target@example.invalid'
);

INSERT INTO public.notification_recipients (id, email, name, notification_type, active)
VALUES ('ad300000-0000-4000-8000-000000000001', 'ops-notice@example.invalid', 'Ops', 'daily_report', true);

-- Temporarily grant SELECT on notification_recipients in this rolled-back test transaction
-- so RLS enforcement (not missing GRANTs) is proven directly for machine and distributor actors.
GRANT SELECT ON TABLE public.notification_recipients TO authenticated;

SET LOCAL ROLE authenticated;

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), true, 'active human admin passes is_human_admin_user');
SELECT is((SELECT count(*)::integer FROM public.admin_audit_events WHERE id = 'ad200000-0000-4000-8000-000000000001'), 1, 'human admin reads admin_audit_events');
SELECT ok((SELECT count(*)::integer FROM public.admin_users) >= 5, 'human admin reads full admin_users roster');
SELECT is((SELECT count(*)::integer FROM public.notification_recipients WHERE id = 'ad300000-0000-4000-8000-000000000001'), 1, 'human admin reads notification_recipients under grant');

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), false, 'active human legacy NULL-role membership fails is_human_admin_user');

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), false, 'active distributor fails is_human_admin_user');
SELECT is((SELECT count(*)::integer FROM public.admin_audit_events WHERE id = 'ad200000-0000-4000-8000-000000000001'), 0, 'distributor sees zero admin_audit_events');
SELECT is((SELECT count(*)::integer FROM public.notification_recipients WHERE id = 'ad300000-0000-4000-8000-000000000001'), 0, 'distributor sees zero notification_recipients');
SELECT is((SELECT count(*)::integer FROM public.admin_users), 1, 'distributor sees only own active admin_users row');

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000004","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), false, 'machine-actor admin fails is_human_admin_user');
SELECT is((SELECT count(*)::integer FROM public.admin_audit_events WHERE id = 'ad200000-0000-4000-8000-000000000001'), 0, 'machine-actor admin sees zero admin_audit_events');
SELECT is((SELECT count(*)::integer FROM public.notification_recipients WHERE id = 'ad300000-0000-4000-8000-000000000001'), 0, 'machine-actor admin sees zero notification_recipients');
SELECT is((SELECT count(*)::integer FROM public.admin_users), 1, 'machine-actor admin sees only own admin_users row');

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000005","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), false, 'revoked human admin fails is_human_admin_user');
SELECT is((SELECT count(*)::integer FROM public.admin_audit_events WHERE id = 'ad200000-0000-4000-8000-000000000001'), 0, 'revoked human admin sees zero admin_audit_events');
SELECT is((SELECT count(*)::integer FROM public.admin_users), 0, 'revoked admin sees zero admin_users rows');

SELECT set_config('request.jwt.claims', '{"sub":"ad100000-0000-4000-8000-000000000006","role":"authenticated"}', true);
SELECT is(public.is_human_admin_user(), false, 'plain customer fails is_human_admin_user');
SELECT is((SELECT count(*)::integer FROM public.admin_audit_events WHERE id = 'ad200000-0000-4000-8000-000000000001'), 0, 'plain customer sees zero admin_audit_events');
SELECT is((SELECT count(*)::integer FROM public.admin_users), 0, 'plain customer sees zero admin_users rows');

SELECT throws_ok(
  $$TRUNCATE TABLE public.addresses$$,
  '42501',
  NULL,
  'authenticated role cannot truncate addresses'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
