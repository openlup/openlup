-- pgTAP: newsletter webhook atomicity, event-time ordering, suppression precedence,
-- tie-breaking, undated/future subscribe rejection, and sync outbox guards.

BEGIN;
SELECT plan(41);

INSERT INTO public.communication_contacts (id, normalized_email, display_email, status)
VALUES
  ('c1000000-0000-4000-8000-000000000001', 'nl-grant@example.invalid', 'nl-grant@example.invalid', 'active'),
  ('c1000000-0000-4000-8000-000000000002', 'nl-suppressed@example.invalid', 'nl-suppressed@example.invalid', 'active'),
  ('c1000000-0000-4000-8000-000000000003', 'nl-tie@example.invalid', 'nl-tie@example.invalid', 'active'),
  ('c1000000-0000-4000-8000-000000000004', 'nl-fanout@example.invalid', 'nl-fanout@example.invalid', 'active'),
  ('c1000000-0000-4000-8000-000000000005', 'nl-recover@example.invalid', 'nl-recover@example.invalid', 'active');

-- 1. Valid dated subscribe grants permission, updates profile, emits sync outbox.
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-grant-1', 'subscribe', 'nl-grant@example.invalid',
    'prof-grant-1', 'list-1', 'marketing_newsletter', NULL, 'granted',
    'provider_verified_opt_in', now() - interval '2 hours', '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'status'),
  'processed',
  'dated verified subscribe processes cleanly'
);
SELECT is(
  (SELECT state FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000001' AND purpose = 'marketing_newsletter'),
  'granted',
  'dated verified subscribe grants marketing_newsletter permission'
);
SELECT is(
  (SELECT status FROM public.communication_provider_profiles
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000001' AND purpose = 'marketing_newsletter'),
  'active',
  'dated verified subscribe sets provider profile status to active'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000001' AND purpose = 'marketing_newsletter' AND event_type = 'subscribe'),
  1,
  'dated verified subscribe queues one subscribe sync outbox row'
);

-- 2. Replaying an already processed event is an idempotent no-op.
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-grant-1', 'subscribe', 'nl-grant@example.invalid',
    'prof-grant-1', 'list-1', 'marketing_newsletter', NULL, 'granted',
    'provider_verified_opt_in', now() - interval '2 hours', '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'replayed'),
  'true',
  'replaying a processed provider event reports replayed = true'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000001' AND purpose = 'marketing_newsletter'),
  1,
  'replay does not emit duplicate sync outbox rows'
);

-- 3. Out-of-order late subscribe cannot overwrite newer unsubscribe/suppression.
SELECT public.communication_record_permission_event(
  'c1000000-0000-4000-8000-000000000002', 'marketing_newsletter', 'denied',
  'customer_preference_center', '{}'::jsonb, 'customer_opt_out', '{}'::jsonb,
  now() - interval '1 hour', false
);
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-late-subscribe-1', 'subscribe', 'nl-suppressed@example.invalid',
    'prof-late-1', NULL, 'marketing_newsletter', NULL, 'granted',
    'provider_verified_opt_in', now() - interval '3 hours', '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'status'),
  'processed',
  'older subscribe completes processing without failing delivery'
);
SELECT is(
  (SELECT state FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000002' AND purpose = 'marketing_newsletter'),
  'denied',
  'out-of-order older subscribe leaves newer denied permission intact'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_permission_events
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000002' AND purpose = 'marketing_newsletter' AND state = 'granted'),
  1,
  'out-of-order subscribe still appends historical audit row'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000002'),
  0,
  'out-of-order subscribe queues zero sync outbox events'
);

-- 4. Equal-timestamp tie-breaking: suppressed/denied beats granted regardless of arrival order.
WITH shared_ts AS (SELECT now() - interval '30 minutes' AS t)
SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-tie-grant-first', 'subscribe', 'nl-tie@example.invalid',
  NULL, NULL, 'marketing_newsletter', NULL, 'granted',
  'provider_verified_opt_in', (SELECT t FROM shared_ts), '{}'::jsonb, '{}'::jsonb, 'received'
);
WITH shared_ts AS (SELECT captured_at AS t FROM public.communication_permissions WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_newsletter')
SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-tie-unsub-second', 'unsubscribe', 'nl-tie@example.invalid',
  NULL, NULL, 'marketing_newsletter', NULL, 'suppressed',
  'provider_unsubscribe', (SELECT t FROM shared_ts), '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (SELECT state FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_newsletter'),
  'suppressed',
  'at identical timestamp, unsubscribe beats earlier grant'
);

WITH shared_ts AS (SELECT now() - interval '25 minutes' AS t)
SELECT public.communication_record_permission_event(
  'c1000000-0000-4000-8000-000000000003', 'marketing_launch_offer', 'denied',
  'customer_preference_center', '{}'::jsonb, 'customer_opt_out', '{}'::jsonb,
  (SELECT t FROM shared_ts), false
);
WITH shared_ts AS (SELECT captured_at AS t FROM public.communication_permissions WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_launch_offer')
SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-tie-grant-second', 'subscribe', 'nl-tie@example.invalid',
  NULL, NULL, 'marketing_launch_offer', NULL, 'granted',
  'provider_verified_opt_in', (SELECT t FROM shared_ts), '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (SELECT state FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_launch_offer'),
  'denied',
  'at identical timestamp, later grant cannot overwrite earlier denied'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_launch_offer'),
  0,
  'superseded tie grant does not enqueue subscribe sync outbox row'
);

-- 5. Webhook subscribe never revives suppressed even with strictly newer timestamp.
SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-revive-attempt', 'subscribe', 'nl-tie@example.invalid',
  'prof-tie-1', NULL, 'marketing_newsletter', NULL, 'granted',
  'provider_verified_opt_in', now() - interval '1 minute', '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (SELECT state FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_newsletter'),
  'suppressed',
  'newer webhook subscribe does not lift existing suppression'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_provider_profiles
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND status = 'active'),
  0,
  'ignored re-grant against suppression does not mark provider profile active'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000003' AND purpose = 'marketing_newsletter' AND event_type = 'subscribe'),
  1,
  'ignored re-grant does not enqueue another subscribe sync row'
);

-- 6. Undated and future webhook subscribe events are ignored and do not grant.
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-undated-sub', 'subscribe', 'nl-fanout@example.invalid',
    NULL, NULL, 'marketing_newsletter', NULL, 'granted',
    'provider_verified_opt_in', NULL, '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'status'),
  'ignored',
  'undated webhook subscribe is ignored'
);
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-future-sub', 'subscribe', 'nl-fanout@example.invalid',
    NULL, NULL, 'marketing_newsletter', NULL, 'granted',
    'provider_verified_opt_in', now() + interval '10 minutes', '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'status'),
  'ignored',
  'future-dated webhook subscribe is ignored'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000004'),
  0,
  'undated and future webhook subscribe events write zero permissions'
);
SELECT is(
  (SELECT processing_status FROM public.communication_provider_events
    WHERE provider_kind = 'noop_newsletter' AND provider_event_id = 'evt-future-sub'),
  'ignored',
  'future webhook subscribe persists ignored status'
);

-- 7. Unspecified purpose fans out to both marketing purposes atomically.
SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-fanout-unsub', 'unsubscribe', 'nl-fanout@example.invalid',
  'prof-fanout-1', NULL, NULL, NULL, 'suppressed',
  'provider_unsubscribe', now() - interval '5 minutes', '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000004' AND state = 'suppressed'
      AND purpose IN ('marketing_launch_offer', 'marketing_newsletter')),
  2,
  'purpose=NULL unsubscribe suppresses both marketing purposes atomically'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_provider_profiles
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000004' AND status = 'suppressed'),
  2,
  'purpose=NULL unsubscribe updates provider profiles for both purposes'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000004' AND event_type = 'suppress'),
  2,
  'purpose=NULL unsubscribe queues suppress outbox work for both purposes'
);

-- 8. Forced failure on second purpose rolls back entire webhook event, first purpose, and outbox.
CREATE FUNCTION public.test_fail_second_purpose() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purpose = 'marketing_newsletter' AND NEW.reason = 'atomic_abort_test' THEN
    RAISE EXCEPTION 'forced_second_purpose_failure';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER test_fail_second_purpose
BEFORE INSERT ON public.communication_permission_events
FOR EACH ROW EXECUTE FUNCTION public.test_fail_second_purpose();

SELECT throws_ok(
  $$SELECT public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-atomic-abort', 'unsubscribe', 'nl-recover@example.invalid',
    NULL, NULL, NULL, NULL, 'suppressed', 'atomic_abort_test',
    now() - interval '2 minutes', '{}'::jsonb, '{}'::jsonb, 'received'
  )$$,
  'P0001',
  'forced_second_purpose_failure',
  'mid-loop failure aborts entire atomic webhook call'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_provider_events
    WHERE provider_kind = 'noop_newsletter' AND provider_event_id = 'evt-atomic-abort'),
  0,
  'atomic rollback removes provider event row'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000005'),
  0,
  'atomic rollback leaves zero partial permissions from first purpose'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_sync_outbox
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000005'),
  0,
  'atomic rollback leaves zero outbox rows'
);
DROP TRIGGER test_fail_second_purpose ON public.communication_permission_events;
DROP FUNCTION public.test_fail_second_purpose();

-- 9. Incomplete 'received' row from prior split flow recovers rather than returning replayed.
SELECT public.communication_record_provider_event(
  'noop_newsletter', 'evt-stuck-received', 'unsubscribe', 'nl-recover@example.invalid',
  NULL, NULL, 'suppressed', '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (public.communication_process_newsletter_webhook_event(
    'noop_newsletter', 'evt-stuck-received', 'unsubscribe', 'nl-recover@example.invalid',
    NULL, NULL, NULL, NULL, 'suppressed', 'provider_unsubscribe',
    now() - interval '2 minutes', '{}'::jsonb, '{}'::jsonb, 'received'
  ) ->> 'replayed'),
  'false',
  'stuck received provider event re-processes instead of falsely reporting replayed'
);
SELECT is(
  (SELECT processing_status FROM public.communication_provider_events
    WHERE provider_kind = 'noop_newsletter' AND provider_event_id = 'evt-stuck-received'),
  'processed',
  'recovered provider event advances to processed'
);
SELECT is(
  (SELECT count(*)::integer FROM public.communication_permissions
    WHERE contact_id = 'c1000000-0000-4000-8000-000000000005' AND state = 'suppressed'),
  2,
  'recovered provider event suppresses both purposes'
);

-- 10. Pre-dispatch marketing sync check blocks queued subscribe once permission leaves granted.
WITH claimed AS (
  SELECT id, claim_token
    FROM public.communication_sync_outbox
   WHERE contact_id = 'c1000000-0000-4000-8000-000000000001'
     AND purpose = 'marketing_newsletter'
   LIMIT 1
)
UPDATE public.communication_sync_outbox o
   SET status = 'processing',
       claim_token = gen_random_uuid()
  FROM claimed c
 WHERE o.id = c.id;

SELECT is(
  (SELECT public.communication_can_dispatch_marketing_sync(o.id, o.claim_token)
     FROM public.communication_sync_outbox o
    WHERE o.contact_id = 'c1000000-0000-4000-8000-000000000001'
      AND o.purpose = 'marketing_newsletter' AND o.status = 'processing' LIMIT 1),
  true,
  'can_dispatch_marketing_sync returns true while current permission is granted'
);

SELECT public.communication_process_newsletter_webhook_event(
  'noop_newsletter', 'evt-withdraw-after-grant', 'unsubscribe', 'nl-grant@example.invalid',
  NULL, NULL, 'marketing_newsletter', NULL, 'suppressed', 'provider_unsubscribe',
  now() - interval '1 minute', '{}'::jsonb, '{}'::jsonb, 'received'
);
SELECT is(
  (SELECT public.communication_can_dispatch_marketing_sync(o.id, o.claim_token)
     FROM public.communication_sync_outbox o
    WHERE o.contact_id = 'c1000000-0000-4000-8000-000000000001'
      AND o.purpose = 'marketing_newsletter' AND o.status = 'processing' LIMIT 1),
  false,
  'can_dispatch_marketing_sync blocks queued subscribe after suppression'
);

-- 11. Function execute privileges are limited strictly to service_role.
SELECT ok(has_function_privilege('service_role', 'public.communication_record_permission_event(uuid,text,text,text,jsonb,text,jsonb,timestamptz,boolean)', 'EXECUTE'), 'service_role can execute record_permission_event');
SELECT ok(NOT has_function_privilege('anon', 'public.communication_record_permission_event(uuid,text,text,text,jsonb,text,jsonb,timestamptz,boolean)', 'EXECUTE'), 'anon cannot execute record_permission_event');
SELECT ok(NOT has_function_privilege('authenticated', 'public.communication_record_permission_event(uuid,text,text,text,jsonb,text,jsonb,timestamptz,boolean)', 'EXECUTE'), 'authenticated cannot execute record_permission_event');

SELECT ok(has_function_privilege('service_role', 'public.communication_process_newsletter_webhook_event(text,text,text,text,text,text,text,text[],text,text,timestamptz,jsonb,jsonb,text)', 'EXECUTE'), 'service_role can execute process_newsletter_webhook_event');
SELECT ok(NOT has_function_privilege('anon', 'public.communication_process_newsletter_webhook_event(text,text,text,text,text,text,text,text[],text,text,timestamptz,jsonb,jsonb,text)', 'EXECUTE'), 'anon cannot execute process_newsletter_webhook_event');
SELECT ok(NOT has_function_privilege('authenticated', 'public.communication_process_newsletter_webhook_event(text,text,text,text,text,text,text,text[],text,text,timestamptz,jsonb,jsonb,text)', 'EXECUTE'), 'authenticated cannot execute process_newsletter_webhook_event');

SELECT ok(has_function_privilege('service_role', 'public.communication_can_dispatch_marketing_sync(uuid,uuid)', 'EXECUTE'), 'service_role can execute can_dispatch_marketing_sync');
SELECT ok(NOT has_function_privilege('anon', 'public.communication_can_dispatch_marketing_sync(uuid,uuid)', 'EXECUTE'), 'anon cannot execute can_dispatch_marketing_sync');
SELECT ok(NOT has_function_privilege('authenticated', 'public.communication_can_dispatch_marketing_sync(uuid,uuid)', 'EXECUTE'), 'authenticated cannot execute can_dispatch_marketing_sync');

SELECT * FROM finish();
ROLLBACK;
