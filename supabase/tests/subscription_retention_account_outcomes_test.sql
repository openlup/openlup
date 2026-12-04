BEGIN;
SELECT no_plan();

INSERT INTO public.clients (id, email) VALUES
  ('b8b10000-0000-4000-8000-000000000001', 'account-retention@example.invalid'),
  ('b8b10000-0000-4000-8000-000000000002', 'other-account-retention@example.invalid');
INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, status, next_cycle_at)
VALUES
  ('b8b20000-0000-4000-8000-000000000001', 'b8b10000-0000-4000-8000-000000000001', 28, 'USD', 'paused', '2029-12-01Z'),
  ('b8b20000-0000-4000-8000-000000000002', 'b8b10000-0000-4000-8000-000000000001', 28, 'USD', 'paused', NULL),
  ('b8b20000-0000-4000-8000-000000000003', 'b8b10000-0000-4000-8000-000000000002', 28, 'USD', 'paused', NULL);
INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, idempotency_key)
VALUES ('b8b20000-0000-4000-8000-000000000001', 'indefinite', '2030-01-15Z', 'retention-account-indefinite');

INSERT INTO public.subscription_cycles (subscription_id, cycle_number, scheduled_at, paid_at, status, engine_idempotency_key) VALUES
  ('b8b20000-0000-4000-8000-000000000001', 1, '2030-01-01Z', '2030-01-02Z', 'paid', 'retention-account-cycle-1'),
  ('b8b20000-0000-4000-8000-000000000001', 2, '2030-01-15Z', NULL, 'paid', 'retention-account-cycle-2'),
  ('b8b20000-0000-4000-8000-000000000001', 3, '2030-01-25Z', NULL, 'skipped', 'retention-account-cycle-3'),
  ('b8b20000-0000-4000-8000-000000000001', 4, '2030-02-15Z', NULL, 'planned', 'retention-account-cycle-4');

CREATE FUNCTION pg_temp.retention(ids uuid[] DEFAULT ARRAY['b8b20000-0000-4000-8000-000000000001'::uuid])
RETURNS TABLE(subscription_id uuid, retention jsonb, pause_resume_preview jsonb)
LANGUAGE sql AS $$
  SELECT * FROM public.customer_self_service_account_retention('b8b10000-0000-4000-8000-000000000001', ids, '2030-01-31Z')
$$;

SELECT ok(NOT has_function_privilege('anon', 'public.customer_self_service_account_retention(uuid,uuid[],timestamptz)', 'EXECUTE'),
  'anonymous callers cannot read retention facts');
SELECT ok(NOT has_function_privilege('authenticated', 'public.customer_self_service_account_retention(uuid,uuid[],timestamptz)', 'EXECUTE'),
  'browser customers cannot call the service RPC directly');
SELECT ok(has_function_privilege('service_role', 'public.customer_self_service_account_retention(uuid,uuid[],timestamptz)', 'EXECUTE'),
  'service role can run the owned read');
SELECT ok(NOT has_table_privilege('anon', 'public.subscription_retention_outcomes', 'SELECT'), 'anonymous role has no outcome access');
SELECT ok(NOT has_table_privilege('authenticated', 'public.subscription_retention_outcomes', 'SELECT'), 'browser role has no outcome access');
SELECT ok(has_table_privilege('service_role', 'public.subscription_retention_outcomes', 'SELECT'), 'service outcome reader remains admitted');
SELECT ok(has_table_privilege('openlup_mcp_reader', 'public.subscription_retention_outcomes', 'SELECT'), 'explicit managed outcome reader remains admitted');
SELECT ok(NOT has_table_privilege('anon', 'public.subscription_save_offer_funnel', 'SELECT'), 'anonymous role has no offer funnel access');
SELECT ok(NOT has_table_privilege('authenticated', 'public.subscription_save_offer_funnel', 'SELECT'), 'browser role has no offer funnel access');
SELECT ok(NOT has_table_privilege('anon', 'public.subscription_save_retention_90d', 'SELECT'), 'anonymous role has no 90-day retention access');
SELECT ok(NOT has_table_privilege('authenticated', 'public.subscription_save_retention_90d', 'SELECT'), 'browser role has no 90-day retention access');
SELECT is((SELECT count(*) FROM pg_temp.retention(ARRAY['b8b20000-0000-4000-8000-000000000003'::uuid])),
  0::bigint, 'foreign IDs are excluded');
SELECT is((SELECT count(*) FROM pg_temp.retention(ARRAY[]::uuid[])), 0::bigint, 'empty scope returns no rows');
SELECT results_eq($$
  SELECT subscription_id FROM pg_temp.retention(
    array_fill('b8b20000-0000-4000-8000-000000000001'::uuid, ARRAY[50]) ||
    ARRAY['b8b20000-0000-4000-8000-000000000002'::uuid]
  )
$$, $$ VALUES ('b8b20000-0000-4000-8000-000000000001'::uuid) $$, 'cap applies to input positions before deduplication');

SELECT is((SELECT pause_resume_preview #>> '{1_month,resumesAt}' FROM pg_temp.retention()),
  '2030-02-28T00:00:00+00:00', 'preview clips a calendar month');
SELECT is((SELECT pause_resume_preview #>> '{2_months,resumesAt}' FROM pg_temp.retention()),
  '2030-04-02T00:00:00+00:00', 'preview uses 61 days');
SELECT is((SELECT pause_resume_preview #>> '{2_weeks,nextCycleAt}' FROM pg_temp.retention()),
  '2030-02-14T00:00:00+00:00', 'forecast floors the old shifted anchor at the pause end');
UPDATE public.subscriptions SET next_cycle_at = '2030-02-05Z' WHERE id = 'b8b20000-0000-4000-8000-000000000001';
SELECT is((SELECT pause_resume_preview #>> '{2_weeks,nextCycleAt}' FROM pg_temp.retention()),
  '2030-03-07T00:00:00+00:00', 'forecast includes elapsed indefinite-pause time');
SELECT results_eq($$
  SELECT retention, pause_resume_preview FROM pg_temp.retention(ARRAY['b8b20000-0000-4000-8000-000000000002'::uuid])
$$, $$ VALUES ('{"nudges":{"onSkip":false,"onReschedule":false}}'::jsonb, NULL::jsonb) $$,
  'nudges are returned without an anchor or pause forecast');

INSERT INTO public.subscription_events (subscription_id, event_type, occurred_at, actor_kind)
VALUES
  ('b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.skip_next_cycle', '2030-01-15Z', 'customer'),
  ('b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.skip_next_cycle', '2030-01-16Z', 'operator'),
  ('b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.skip_next_cycle', '2030-02-01Z', 'customer'),
  ('b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.slide_next_cycle', '2029-12-31Z', 'customer'),
  ('b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.slide_next_cycle', '2030-01-02Z', 'operator');
SELECT is((SELECT retention FROM pg_temp.retention()), '{"nudges":{"onSkip":false,"onReschedule":false}}'::jsonb,
  'paid boundary is strict; earlier slides, operator events and future events are excluded');

INSERT INTO public.subscription_events (id, subscription_id, event_type, occurred_at, payload)
VALUES
  ('b8b30000-0000-4000-8000-000000000001', 'b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.skip_next_cycle',
    '2030-01-31Z', '{"payload":{"survey":{"reasonCode":"example_timing"}}}'),
  ('b8b30000-0000-4000-8000-000000000002', 'b8b20000-0000-4000-8000-000000000001', 'subscription.customer_self_service.slide_next_cycle',
    '2030-01-01Z', '{"payload":{"saveOffer":{"offerId":"calendar","kind":"slide","accepted":true}}}'),
  ('b8b30000-0000-4000-8000-000000000003', 'b8b20000-0000-4000-8000-000000000002', 'subscription.customer_self_service.slide_next_cycle',
    '2029-01-01Z', '{}'),
  ('b8b30000-0000-4000-8000-000000000004', 'b8b20000-0000-4000-8000-000000000002', 'subscription.customer_self_service.resize_bundle',
    '2030-01-12Z', '{}'),
  ('b8b30000-0000-4000-8000-000000000005', 'b8b20000-0000-4000-8000-000000000002', 'subscription.customer_self_service.resize_bundle',
    '2030-01-13Z', '{"payload":{"saveOffer":{"offerId":"edit","kind":"package_edit","accepted":false}}}'),
  ('b8b30000-0000-4000-8000-000000000006', 'b8b20000-0000-4000-8000-000000000002', 'subscription.customer_self_service.set_pause_resume_date',
    '2030-01-14Z', '{"payload":{"mode":"extend"}}');
SELECT is((SELECT retention FROM pg_temp.retention()), '{"nudges":{"onSkip":true,"onReschedule":true}}'::jsonb,
  'now and the third scheduled date are inclusive; null actor is treated as customer');
SELECT is((SELECT retention #>> '{nudges,onReschedule}' FROM pg_temp.retention(ARRAY['b8b20000-0000-4000-8000-000000000002'::uuid])),
  'true', 'missing reschedule cutoff is unbounded');
INSERT INTO public.subscription_events (subscription_id, event_type, occurred_at, created_at, actor_kind)
VALUES ('b8b20000-0000-4000-8000-000000000001', 'subscription.package_changed', '2030-01-31Z', now() + interval '1 second', 'operator');
SELECT is((SELECT retention #>> '{nudges,onSkip}' FROM pg_temp.retention()), 'false',
  'a subsequent package change at the same business instant clears the skip hint');

SELECT results_eq($$
  SELECT right(event_id::text, 1), cancel_reason_code, save_offer_kind, save_offer_accepted
  FROM public.subscription_retention_outcomes WHERE event_id::text LIKE 'b8b30000-%' ORDER BY event_id
$$, $$
  VALUES ('1', 'example_timing', NULL, NULL::boolean), ('2', NULL, 'slide', true),
    ('5', NULL, 'package_edit', false), ('6', NULL, NULL, NULL)
$$, 'outcomes include attributed scheduling and resize plus bare date edits');
SELECT is((SELECT offered FROM public.subscription_save_offer_funnel WHERE save_offer_kind = 'slide' AND cancel_reason_code = 'unknown'),
  1::bigint, 'funnel counts the newly projected offer under its unchanged predicate');
SELECT results_eq($$
  SELECT event_id FROM public.subscription_save_retention_90d WHERE event_id::text LIKE 'b8b30000-%'
$$, $$ VALUES ('b8b30000-0000-4000-8000-000000000002'::uuid) $$,
  '90-day view includes only accepted newly projected offers under its unchanged predicate');

SELECT * FROM finish();
ROLLBACK;
