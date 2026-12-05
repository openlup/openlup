BEGIN;
SELECT plan(10);
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

SELECT extensions.dblink_connect('retention_customer', 'host=' || host(inet_server_addr())
  || ' port=' || inet_server_port() || ' dbname=' || current_database() || ' user=postgres password=postgres');

SELECT extensions.dblink_exec('retention_customer', $fixture$
  INSERT INTO auth.users (id) VALUES ('b8c10000-0000-4000-8000-000000000001');
  INSERT INTO public.clients (id, auth_user_id, email)
  VALUES ('b8c20000-0000-4000-8000-000000000001', 'b8c10000-0000-4000-8000-000000000001', 'retention-lock@example.invalid');
  INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, status, next_cycle_at)
  VALUES ('b8c30000-0000-4000-8000-000000000001', 'b8c20000-0000-4000-8000-000000000001', 28, 'USD', 'paused', '2031-02-01Z');
  INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, ends_at, idempotency_key)
  VALUES ('b8c30000-0000-4000-8000-000000000001', '2_weeks', '2031-02-01Z', '2031-02-15Z', 'retention-locked-window');
$fixture$);

SELECT extensions.dblink_exec('retention_customer', 'BEGIN; SET LOCAL lock_timeout = ''2s''; SET LOCAL ROLE service_role');
SELECT is(
  (SELECT id FROM extensions.dblink('retention_customer', $lock$
    SELECT id FROM public.subscriptions WHERE id = 'b8c30000-0000-4000-8000-000000000001' FOR UPDATE
  $lock$) AS locked(id uuid)),
  'b8c30000-0000-4000-8000-000000000001'::uuid, 'customer transaction holds the subscription lock');

SET LOCAL lock_timeout = '500ms';
SELECT is(public.subscription_auto_resume_due(100, '2031-02-15Z'),
  '{"ok":true,"failed":0,"scanned":0,"skipped":0,"resumed":0}'::jsonb,
  'auto-resume skips the subscription locked by the customer before taking any window lock');

SELECT extensions.dblink_connect('retention_date_writer', 'host=' || host(inet_server_addr())
  || ' port=' || inet_server_port() || ' dbname=' || current_database() || ' user=postgres password=postgres');
SELECT extensions.dblink_exec('retention_date_writer', 'SET statement_timeout = ''10s''; SET ROLE service_role');
SELECT set_config('openlup_test.retention_date_writer_pid', pid::text, true)
FROM extensions.dblink('retention_date_writer', 'SELECT pg_backend_pid()') worker(pid integer);
SELECT extensions.dblink_send_query('retention_date_writer', $edit$
  SELECT public.customer_self_service_apply_subscription_action(
    'b8c10000-0000-4000-8000-000000000001', 'retention-lock-edit',
    'b8c30000-0000-4000-8000-000000000001', 'set_pause_resume_date', '{"mode":"extend"}', '2031-02-15Z'
  ) #>> '{subscriptionAction,status}'
$edit$);
DO $$
DECLARE
  worker integer := current_setting('openlup_test.retention_date_writer_pid')::integer;
  deadline timestamptz := clock_timestamp() + interval '3 seconds';
BEGIN
  WHILE cardinality(pg_blocking_pids(worker)) = 0 AND clock_timestamp() < deadline LOOP
    PERFORM pg_sleep(0.01);
  END LOOP;
END;
$$;
SELECT ok(cardinality(pg_blocking_pids(current_setting('openlup_test.retention_date_writer_pid')::integer)) > 0,
  'concurrent date edit waits at the subscription lock');
SAVEPOINT date_window_lock;
SELECT lives_ok($$ SELECT 1 FROM public.subscription_pause_windows
  WHERE idempotency_key = 'retention-locked-window' FOR UPDATE NOWAIT $$,
  'waiting date edit holds no pause window lock');
ROLLBACK TO SAVEPOINT date_window_lock;

SELECT is(
  (SELECT status FROM extensions.dblink('retention_customer', $edit$
    SELECT public.customer_self_service_apply_subscription_action(
      'b8c10000-0000-4000-8000-000000000001', 'retention-lock-edit',
      'b8c30000-0000-4000-8000-000000000001', 'set_pause_resume_date', '{"mode":"extend"}', '2031-02-15Z'
    ) #>> '{subscriptionAction,status}'
  $edit$) AS edited(status text)),
  'applied', 'the customer taking the window lock can extend the due end');
SELECT extensions.dblink_connect('retention_competitor', 'host=' || host(inet_server_addr())
  || ' port=' || inet_server_port() || ' dbname=' || current_database() || ' user=postgres password=postgres');
SELECT extensions.dblink_exec('retention_competitor', $setup$
  SET statement_timeout = '10s';
  CREATE FUNCTION pg_temp.try_competing_slide() RETURNS text LANGUAGE plpgsql AS $body$
  BEGIN
    RETURN public.customer_self_service_apply_subscription_action(
      'b8c10000-0000-4000-8000-000000000001', 'retention-lock-edit',
      'b8c30000-0000-4000-8000-000000000001', 'slide_next_cycle',
      '{"newNextCycleAt":"2031-02-20T00:00:00Z"}', '2031-02-15Z'
    ) #>> '{subscriptionAction,status}';
  EXCEPTION WHEN raise_exception THEN
    RETURN SQLERRM;
  END;
  $body$;
  GRANT EXECUTE ON FUNCTION pg_temp.try_competing_slide() TO service_role;
  SET ROLE service_role;
$setup$);
SELECT set_config('openlup_test.retention_competitor_pid', pid::text, true)
FROM extensions.dblink('retention_competitor', 'SELECT pg_backend_pid()') worker(pid integer);
SELECT extensions.dblink_send_query('retention_competitor', 'SELECT pg_temp.try_competing_slide()');

-- Wait for observable contention so the date-edit receipt is still uncommitted
-- when the competitor performs its pre-delegation receipt check.
DO $$
DECLARE
  worker integer := current_setting('openlup_test.retention_competitor_pid')::integer;
  deadline timestamptz := clock_timestamp() + interval '3 seconds';
BEGIN
  WHILE cardinality(pg_blocking_pids(worker)) = 0 AND clock_timestamp() < deadline LOOP
    PERFORM pg_sleep(0.01);
  END LOOP;
END;
$$;
SELECT ok(cardinality(pg_blocking_pids(current_setting('openlup_test.retention_competitor_pid')::integer)) > 0,
  'competing schedule action waits for the customer subscription lock');
SELECT extensions.dblink_exec('retention_customer', 'COMMIT');
SELECT is(
  (SELECT result FROM extensions.dblink_get_result('retention_competitor') AS response(result text)),
  'customer_self_service_conflict', 'the racing schedule action cannot replay the date-edit receipt');
SELECT is((SELECT status FROM extensions.dblink_get_result('retention_date_writer') AS response(status text)),
  'replayed', 'same date edit waiting on the root replays the winning receipt');
SELECT extensions.dblink_disconnect('retention_date_writer');
SELECT extensions.dblink_disconnect('retention_competitor');
SELECT is(
  (SELECT status FROM extensions.dblink('retention_customer', $replay$
    SELECT public.customer_self_service_apply_subscription_action(
      'b8c10000-0000-4000-8000-000000000001', 'retention-lock-edit',
      'b8c30000-0000-4000-8000-000000000001', 'set_pause_resume_date', '{"mode":"extend"}', '2031-02-15Z'
    ) #>> '{subscriptionAction,status}'
  $replay$) AS edited(status text)),
  'replayed', 'the exact edit replays after the lock is released');
SELECT is(public.subscription_auto_resume_due(100, '2031-02-15Z')->>'scanned', '0',
  'auto-resume observes the newly committed end');

SELECT extensions.dblink_exec('retention_customer', $cleanup$
  SET lock_timeout = '2s';
  DELETE FROM public.subscription_events WHERE subscription_id = 'b8c30000-0000-4000-8000-000000000001';
  DELETE FROM public.subscription_pause_windows WHERE subscription_id = 'b8c30000-0000-4000-8000-000000000001';
  DELETE FROM public.subscriptions WHERE id = 'b8c30000-0000-4000-8000-000000000001';
  DELETE FROM public.clients WHERE id = 'b8c20000-0000-4000-8000-000000000001';
  DELETE FROM auth.users WHERE id = 'b8c10000-0000-4000-8000-000000000001';
$cleanup$);
SELECT extensions.dblink_disconnect('retention_customer');

SELECT * FROM finish();
ROLLBACK;
