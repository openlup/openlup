-- pgTAP: actual service-role renewal selection preserves concurrent row locking.
-- Owner builds committed fixtures; all renewal calls and refusals use actual service_role.
-- dblink follows the existing subscription_payment_lock_order_test.sql owned-test seam.
BEGIN;
SELECT plan(71);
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
-- The worker has already selected this cycle. An ignored duplicate can still
-- carry a verified prohibition. A prior-version poll can contradict its own
-- classification. Neither may create a dispatch key or replace the refusal.
SAVEPOINT evidence;
UPDATE public.commerce_payment_attempts SET provider_attempt_id='due-payment',
 provider_session_id='due-session',request_payload='{"paymentMethodRef":"pm_due"}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
CREATE FUNCTION pg_temp.retry_due() RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS (SELECT FROM public.subscription_list_due_for_renewal()
   WHERE subscription_id='b7500000-0000-4000-8000-000000000002')
$$;
CREATE FUNCTION pg_temp.assert_held(label text) RETURNS SETOF text LANGUAGE plpgsql AS $$
BEGIN
 RETURN NEXT is(pg_temp.retry_due(),false,label || ' excluded from selection');
 RETURN NEXT throws_ok('SELECT pg_temp.prepare_due()','55000','payment_control_recovery_authority_invalid',
   label || ' blocks stale preparation');
 RETURN NEXT is((SELECT count(*) FROM public.commerce_payment_attempts
   WHERE payment_intent_id=(SELECT id FROM retry_fixture)),1::bigint,label || ' creates no attempt');
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.retry_due(),pg_temp.assert_held(text) TO service_role;
-- A synchronous refusal can be the only retained evidence. Earlier
-- versions promoted numeric attempt codes or advice over restrictions.
SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"declineEvidence":"attempt_code:103","providerErrorCodes":["payment_failed"]}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous attempt 103');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"declineEvidence":"attempt_code:104","providerErrorCodes":["payment_failed"]}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous attempt 104');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"declineEvidence":"attempt_code:106","providerErrorCodes":["payment_failed"]}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous attempt 106');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"providerDeclined":true,"providerErrorCodes":["payment_intent_action_required","try_again_later"]}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous specific action');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"providerDeclined":true,"failureEvidence":{"refusalVerified":true,"code":"payment_intent_mandate_invalid","adviceCode":"try_again_later"}}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous diagnostic mandate');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"providerDeclined":true,"providerErrorCodes":["unknown_error","try_again_later"]}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('synchronous unknown cause');
ROLLBACK TO SAVEPOINT synchronous;
UPDATE public.commerce_payment_attempts SET response_payload='{"providerDeclined":true,
 "providerStatus":"requires_payment_method","providerErrorCodes":["card_declined","insufficient_funds","try_again_later"],
 "failureEvidence":{"refusalVerified":true,"code":"card_declined","declineCode":"insufficient_funds","adviceCode":"try_again_later"}}'
 WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT ok(pg_temp.retry_due(),'synchronous confirmed soft remains due');
SELECT is(pg_temp.prepare_due()->>'status','created','confirmed soft admits one dispatch');
ROLLBACK TO SAVEPOINT synchronous;
INSERT INTO public.inbound_provider_events(provider,provider_event_id,event_type,processing_status,
 payment_intent_id,payment_attempt_id,provider_payment_id,signature_verified,amount_cents,currency,payload)
 SELECT provider,'due-stop','payment.failed','ignored',payment_intent_id,id,'another-payment',true,
 amount_cents,currency,'{"openlupEvidence":{"refusal":{"code":"hard_do_not_retry","hints":["credentialDead"]}}}'
 FROM public.commerce_payment_attempts WHERE payment_intent_id=(SELECT id FROM retry_fixture);
INSERT INTO public.commerce_payment_reconciliation_runs(provider,provider_payment_id,payment_intent_id,
 payment_attempt_id,local_status,provider_status,checked_at,idempotency_key,payload)
 SELECT provider,'due-payment',payment_intent_id,id,'processing',observed.status,observed.checked_at,
 'due-'||observed.status,observed.payload FROM public.commerce_payment_attempts CROSS JOIN (VALUES
 ('pending','1999-12-29'::timestamptz,'{"normalizedStatus":"pending"}'::jsonb),
 ('requires_payment_method','1999-12-31','{"normalizedStatus":"failed","providerStatus":"requires_payment_method",
 "providerPayload":{"status":"requires_payment_method","failureClass":"soft_retryable","neutralReasonHints":["transient"]}}')
 ) observed(status,checked_at,payload) WHERE payment_intent_id=(SELECT id FROM retry_fixture);
SET LOCAL ROLE service_role;
SELECT ok(pg_temp.retry_due(),'confirmed soft after pending remains due despite unrelated verified stop');
RESET ROLE;
SAVEPOINT action;
UPDATE public.inbound_provider_events SET provider_payment_id='due-payment',event_type='payment.requires_action',
 received_at='1999-12-29',payload='{}' WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT ok(pg_temp.retry_due(),'earlier pending event yields to confirmed soft refusal');
RESET ROLE;
UPDATE public.inbound_provider_events SET received_at=now() WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('late action requirement');
ROLLBACK TO SAVEPOINT action;
SAVEPOINT historical;
UPDATE public.commerce_payment_reconciliation_runs SET payload=jsonb_set(payload,'{providerPayload}',
 (payload->'providerPayload') || '{"lastPaymentErrorCode":"authentication_required","declineCode":"insufficient_funds","adviceCode":"try_again_later"}')
 WHERE idempotency_key='due-requires_payment_method';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('historical error conflicts with soft classification');
ROLLBACK TO SAVEPOINT historical;
UPDATE public.commerce_payment_reconciliation_runs SET payload=jsonb_set(payload,'{providerPayload,status}','"processing"')
 WHERE idempotency_key='due-requires_payment_method';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('nested provider status is nonterminal');
ROLLBACK TO SAVEPOINT historical;
SAVEPOINT duplicate;
UPDATE public.inbound_provider_events SET provider_payment_id='due-payment',
 payload='{"openlupEvidence":{"refusal":{"code":"soft_retryable","hints":["transient"]}},
 "failureEvidence":{"refusalVerified":true,"code":"soft_retryable","declineCode":"insufficient_funds"}}'
 WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT ok(pg_temp.retry_due(),'matching verified soft duplicate remains due');
SELECT is(pg_temp.prepare_due()->>'status','created','consistent evidence admits one retry');
ROLLBACK TO SAVEPOINT duplicate;
UPDATE public.inbound_provider_events SET provider_payment_id='due-payment',
 payload='{"openlupEvidence":{"refusal":{"code":"soft_retryable","hints":["transient"]}},
 "failureEvidence":{"refusalVerified":true,"code":"payment_intent_mandate_invalid","adviceCode":"try_again_later"}}'
 WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('specific restriction in historical webhook diagnostics');
ROLLBACK TO SAVEPOINT duplicate;
SAVEPOINT stop;
UPDATE public.inbound_provider_events SET provider_payment_id='due-payment' WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('late verified issuer stop');
ROLLBACK TO SAVEPOINT stop;
SAVEPOINT conflicting;
UPDATE public.inbound_provider_events SET provider_payment_id='due-payment',
 payload='{"openlupEvidence":{"refusal":{"code":"soft_retryable","adviceCode":"try_again_later","hints":["authenticationRequired"]}}}'
 WHERE provider_event_id='due-stop';
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('authentication despite generic advice');
ROLLBACK TO SAVEPOINT conflicting;
-- Model the stored output of the old reader, including its state_changed
-- transition and 24-hour schedule. Roll each mutation back independently.
CREATE FUNCTION pg_temp.legacy_readback(code text) RETURNS void LANGUAGE sql AS $$
 UPDATE public.commerce_payment_reconciliation_runs SET provider_status='pending',
 payload=jsonb_build_object('providerStatus','pending','normalizedStatus','failed',
   'providerPayload',jsonb_build_object('status','pending','declineCode',code,'failureClass','soft_retryable'))
 WHERE idempotency_key='due-requires_payment_method'
$$;
SAVEPOINT legacy;
SELECT pg_temp.legacy_readback('103');
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('pending 103');
ROLLBACK TO SAVEPOINT legacy;
SELECT pg_temp.legacy_readback('104');
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('pending 104');
ROLLBACK TO SAVEPOINT legacy;
SELECT pg_temp.legacy_readback('106');
SET LOCAL ROLE service_role;
SELECT * FROM pg_temp.assert_held('pending 106');
ROLLBACK TO SAVEPOINT legacy;
SELECT pg_temp.legacy_readback('106');
INSERT INTO public.commerce_payment_reconciliation_runs(provider,provider_payment_id,payment_intent_id,
 payment_attempt_id,local_status,provider_status,idempotency_key,payload)
 SELECT provider,provider_payment_id,payment_intent_id,payment_attempt_id,'failed','paid','due-paid',
 '{"normalizedStatus":"succeeded"}' FROM public.commerce_payment_reconciliation_runs
 WHERE idempotency_key='due-requires_payment_method';
SET LOCAL ROLE service_role;
SELECT is(pg_temp.retry_due(),false,'delayed success remains excluded');
SELECT is(pg_temp.prepare_due()->>'id',(SELECT active_attempt_id::text FROM public.commerce_payment_intents
 WHERE id=(SELECT id FROM retry_fixture)),'delayed success replays the original attempt');
SELECT is((SELECT count(*) FROM public.commerce_payment_attempts WHERE payment_intent_id=(SELECT id FROM retry_fixture)),
 1::bigint,'delayed success never creates a second attempt');
ROLLBACK TO SAVEPOINT evidence;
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
SELECT is((SELECT count(*) FROM public.commerce_payment_attempts WHERE payment_intent_id=(SELECT id FROM retry_fixture)),
 0::bigint,'committed fixture cleanup removed the original attempt');
SELECT * FROM finish();
ROLLBACK;
