-- pgTAP: actual service-role renewal selection preserves concurrent row locking.
-- Owner builds committed fixtures; all renewal calls and refusals use actual service_role.
-- dblink follows the existing subscription_payment_lock_order_test.sql owned-test seam.
BEGIN;
SELECT plan(16);
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SELECT extensions.dblink_connect('renewal_lock_a',
  'host=' || host(inet_server_addr()) || ' port=' || inet_server_port()
  || ' dbname=' || current_database() || ' user=postgres password=postgres');
SELECT extensions.dblink_connect('renewal_lock_b',
  'host=' || host(inet_server_addr()) || ' port=' || inet_server_port()
  || ' dbname=' || current_database() || ' user=postgres password=postgres');
-- Existing runner's fixed disposable password; no linked/remote database.
SELECT extensions.dblink_exec('renewal_lock_a', $cleanup$
DELETE FROM public.subscription_events WHERE subscription_id::text LIKE 'b7500000-%';
DELETE FROM public.outbox_events WHERE aggregate_id IN ('b7500000-0000-4000-8000-000000000001','b7500000-0000-4000-8000-000000000002');
DELETE FROM public.commerce_payment_state_transitions WHERE payment_intent_id IN (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
UPDATE public.commerce_payment_intents SET active_attempt_id=NULL WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payment_attempts WHERE payment_intent_id IN (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
DELETE FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payments WHERE order_id IN (SELECT id FROM public.commerce_orders WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
DELETE FROM public.commerce_orders WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_idempotency_keys WHERE idempotency_key LIKE 'fixture-%:b7600000-0000-4000-8000-000000000001%';
DELETE FROM public.subscription_cycles WHERE id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payment_method_refs WHERE id='b7700000-0000-4000-8000-000000000001';
DELETE FROM public.subscriptions WHERE id::text LIKE 'b7500000-%';
DELETE FROM public.clients WHERE id::text LIKE 'b7400000-%';
$cleanup$);
SELECT extensions.dblink_exec('renewal_lock_a', $setup$
INSERT INTO public.clients(id,email) VALUES
 ('b7400000-0000-4000-8000-000000000001','renewal-lock-normal@example.invalid'),
 ('b7400000-0000-4000-8000-000000000002','renewal-lock-retry@example.invalid');
INSERT INTO public.subscriptions(id,client_id,cadence_days,currency,status,next_cycle_at) VALUES
 ('b7500000-0000-4000-8000-000000000001','b7400000-0000-4000-8000-000000000001',28,'USD','active','2000-01-01'),
 ('b7500000-0000-4000-8000-000000000002','b7400000-0000-4000-8000-000000000002',28,'USD','active','2100-01-01');
INSERT INTO public.subscription_cycles(id,subscription_id,cycle_number,scheduled_at,status,engine_idempotency_key,retry_attempt,next_retry_at) VALUES
 ('b7600000-0000-4000-8000-000000000001','b7500000-0000-4000-8000-000000000002',2,'2000-01-01','retry_scheduled','renewal-lock-retry',1,'2000-01-01');
INSERT INTO public.commerce_payment_method_refs(id,client_id,subscription_id,provider_kind,method_kind,provider_customer_ref,provider_method_ref,status,active,consent_snapshot)
 VALUES('b7700000-0000-4000-8000-000000000001','b7400000-0000-4000-8000-000000000002','b7500000-0000-4000-8000-000000000002','example','card','cus_due','pm_due','active',true,'{}');
-- Supply a confirmed failure for each scheduled cycle. A timer alone is insufficient.
DO $declines$
DECLARE row record; intent uuid; order_id uuid;
BEGIN
 FOR row IN SELECT c.*,s.client_id,s.currency FROM public.subscription_cycles c
   JOIN public.subscriptions s ON s.id=c.subscription_id WHERE c.id::text LIKE 'b7600000-%' LOOP
   order_id:=gen_random_uuid();
   INSERT INTO public.commerce_orders(id,client_id,currency,region_code,status,total_cents,subtotal_cents,mode,subscription_id,subscription_cycle_id)
     VALUES(order_id,row.client_id,row.currency,'ZZ','draft',100,100,'subscription_cycle',row.subscription_id,row.id);
   intent:=(public.commerce_payment_control_create_intent('fixture-create:'||row.id,'subscription_cycle',
     order_id,row.subscription_id,row.id,100,row.currency,'{}')#>>'{paymentIntent,id}')::uuid;
   UPDATE public.subscription_cycles SET retry_attempt=0,status='payment_failed',next_retry_at=NULL WHERE id=row.id;
   PERFORM public.commerce_payment_control_record_attempt('fixture-attempt:'||row.id,intent,'example',NULL,NULL,'processing',NULL,'{}','{}');
   PERFORM public.commerce_payment_control_apply_result('fixture-result:'||row.id,intent,NULL,'failed',
     row.next_retry_at-interval '24 hours','declined','soft_retryable','neutral_hint');
 END LOOP;
END; $declines$;
$setup$);
SELECT extensions.dblink_exec('renewal_lock_a','BEGIN; SET LOCAL lock_timeout = ''2s''; SET LOCAL statement_timeout = ''10s''; SET LOCAL ROLE service_role');
SELECT extensions.dblink_exec('renewal_lock_b','BEGIN; SET LOCAL lock_timeout = ''2s''; SET LOCAL statement_timeout = ''10s''; SET LOCAL ROLE service_role');
SELECT is((SELECT role_name FROM extensions.dblink('renewal_lock_a','SELECT current_user::text') AS r(role_name text)),
 'service_role', 'first renewal connection uses actual service_role');
SELECT is((SELECT role_name FROM extensions.dblink('renewal_lock_b','SELECT current_user::text') AS r(role_name text)),
 'service_role', 'second renewal connection uses actual service_role');
SELECT is((SELECT count(*)::integer FROM extensions.dblink('renewal_lock_a',
 $q$SELECT subscription_id FROM public.subscription_list_due_for_renewal(500,'2000-01-02') WHERE subscription_id::text LIKE 'b7500000-%'$q$) AS r(id uuid)),
 2,'first service selector locks both normal and retry rows');
SELECT is((SELECT count(*)::integer FROM extensions.dblink('renewal_lock_b',
 $q$SELECT subscription_id FROM public.subscription_list_due_for_renewal(500,'2000-01-02') WHERE subscription_id::text LIKE 'b7500000-%'$q$) AS r(id uuid)),
 0,'second service selector skips both rows while first transaction owns locks');
SELECT extensions.dblink_exec('renewal_lock_a','ROLLBACK');
SELECT is((SELECT count(*)::integer FROM extensions.dblink('renewal_lock_b',
 $q$SELECT subscription_id FROM public.subscription_list_due_for_renewal(500,'2000-01-02') WHERE subscription_id::text LIKE 'b7500000-%'$q$) AS r(id uuid)),
 2,'released normal and retry rows become eligible again');
SELECT extensions.dblink_exec('renewal_lock_b','ROLLBACK');
-- Reuse the due ordinary retry, without any recovery token. Exercise the
-- exact preparation twice, then roll back before racing method withdrawal.
CREATE TEMP TABLE retry_fixture AS SELECT id FROM public.commerce_payment_intents
 WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
GRANT SELECT ON retry_fixture TO service_role;
CREATE FUNCTION pg_temp.prepare_due() RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.commerce_payment_control_prepare_provider_attempt(
   'fixture-due-prepare',(SELECT id FROM retry_fixture),'example','fixture-due-provider',
   'fixture-due-fingerprint','off_session_payment','pm_due','{}') -> 'paymentAttempt'
$$;
GRANT EXECUTE ON FUNCTION pg_temp.prepare_due() TO service_role;
SAVEPOINT valid_method;
SET LOCAL ROLE service_role;
SELECT is((SELECT provider_method_ref FROM public.subscription_list_due_for_renewal(500,'2000-01-02')
 WHERE subscription_id='b7500000-0000-4000-8000-000000000002'),'pm_due','due selector observes active method');
CREATE TEMP TABLE prepared_due AS SELECT pg_temp.prepare_due() AS first_attempt;
CREATE TEMP TABLE replay_due AS SELECT pg_temp.prepare_due() AS replay;
SELECT is(first_attempt->>'status','created','active method admits a fresh soft retry') FROM prepared_due;
SELECT is(replay->>'replayed','true','same preparation returns a replay') FROM replay_due;
SELECT is(replay->>'id',first_attempt->>'id','replay returns the original attempt ID') FROM prepared_due,replay_due;
RESET ROLE;
SELECT is((SELECT count(*) FROM public.commerce_payment_attempts WHERE payment_intent_id=(SELECT id FROM retry_fixture)),
 2::bigint,'exactly one new attempt across fresh admission and replay');
GRANT EXECUTE ON FUNCTION pg_temp.prepare_due() TO service_role;
ROLLBACK TO SAVEPOINT valid_method;
SELECT extensions.dblink_exec('renewal_lock_a','BEGIN; SET LOCAL ROLE service_role');
SELECT * FROM extensions.dblink('renewal_lock_a',$q$SELECT public.commerce_payment_method_ref_deactivate(
 'fixture-deactivate','b7700000-0000-4000-8000-000000000001','withdrawn')$q$) AS r(result jsonb);
SAVEPOINT concurrent_method;
SET LOCAL ROLE service_role;
SET LOCAL lock_timeout='200ms';
SELECT throws_ok('SELECT pg_temp.prepare_due()','55P03',NULL,'admission waits for concurrent method update');
ROLLBACK TO SAVEPOINT concurrent_method;
SELECT extensions.dblink_exec('renewal_lock_a','COMMIT');
SAVEPOINT stale_method;
SET LOCAL ROLE service_role;
SELECT throws_ok('SELECT pg_temp.prepare_due()','55000','payment_control_recovery_authority_invalid',
 'withdrawal wins before dispatch even though retry schedule is still due');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.commerce_payment_attempts WHERE payment_intent_id=(SELECT id FROM retry_fixture)),
 1::bigint,'withdrawn method creates no attempt after original refusal');
ROLLBACK TO SAVEPOINT stale_method;
SAVEPOINT raw_write;
SET LOCAL ROLE service_role;
SELECT lives_ok($q$UPDATE public.subscriptions SET updated_at=updated_at WHERE id='b7500000-0000-4000-8000-000000000001'$q$,
 'column grant really permits raw updated_at mutation, not just locking');
SELECT throws_ok($q$UPDATE public.subscriptions SET status='paused' WHERE id='b7500000-0000-4000-8000-000000000001'$q$,
 '42501',NULL,'service cannot use locking admission to write status');
SELECT throws_ok($q$UPDATE public.subscriptions SET next_cycle_at='2100-01-01' WHERE id='b7500000-0000-4000-8000-000000000001'$q$,
 '42501',NULL,'service cannot use locking admission to write renewal schedule');
RESET ROLE;
-- Release the raw-write witness lock before committed remote cleanup.
ROLLBACK TO SAVEPOINT raw_write;
SELECT extensions.dblink_exec('renewal_lock_a', $cleanup$
DELETE FROM public.subscription_events WHERE subscription_id::text LIKE 'b7500000-%';
DELETE FROM public.outbox_events WHERE aggregate_id IN ('b7500000-0000-4000-8000-000000000001','b7500000-0000-4000-8000-000000000002');
DELETE FROM public.commerce_payment_state_transitions WHERE payment_intent_id IN (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
UPDATE public.commerce_payment_intents SET active_attempt_id=NULL WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payment_attempts WHERE payment_intent_id IN (SELECT id FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
DELETE FROM public.commerce_payment_intents WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payments WHERE order_id IN (SELECT id FROM public.commerce_orders WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001');
DELETE FROM public.commerce_orders WHERE subscription_cycle_id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_idempotency_keys WHERE idempotency_key LIKE 'fixture-%:b7600000-0000-4000-8000-000000000001%';
DELETE FROM public.subscription_cycles WHERE id='b7600000-0000-4000-8000-000000000001';
DELETE FROM public.commerce_payment_method_refs WHERE id='b7700000-0000-4000-8000-000000000001';
DELETE FROM public.subscriptions WHERE id::text LIKE 'b7500000-%';
DELETE FROM public.clients WHERE id::text LIKE 'b7400000-%';
$cleanup$);
SELECT extensions.dblink_disconnect('renewal_lock_a');
SELECT extensions.dblink_disconnect('renewal_lock_b');
SELECT * FROM finish();
ROLLBACK;
