BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT no_plan();

INSERT INTO auth.users (id) VALUES
  ('b8a10000-0000-4000-8000-000000000001'),
  ('b8a10000-0000-4000-8000-000000000002');
INSERT INTO public.clients (id, auth_user_id, email) VALUES
  ('b8a20000-0000-4000-8000-000000000001', 'b8a10000-0000-4000-8000-000000000001', 'retention@example.invalid'),
  ('b8a20000-0000-4000-8000-000000000002', 'b8a10000-0000-4000-8000-000000000002', 'other-retention@example.invalid');
INSERT INTO public.catalog_products (id, slug, name, status)
VALUES ('b8a40000-0000-4000-8000-000000000001', 'retention-fixture', 'Retention fixture', 'active');
INSERT INTO public.catalog_skus (id, product_id, sku, title, status, pet_type, net_weight_g, kcal_per_unit)
VALUES ('b8a50000-0000-4000-8000-000000000001', 'b8a40000-0000-4000-8000-000000000001', 'RETENTION-FIXTURE', 'Retention fixture', 'active', 'other', 100, 100);
INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, status, next_cycle_at, payment_method_kind, payment_method_ref)
SELECT id, 'b8a20000-0000-4000-8000-000000000001', 28, 'USD', 'paused', anchor, 'card', 'test-payment'
FROM (VALUES
  ('b8a30000-0000-4000-8000-000000000001'::uuid, '2030-03-01T00:00:00.125Z'::timestamptz),
  ('b8a30000-0000-4000-8000-000000000002', '2030-01-15T00:00:00Z'),
  ('b8a30000-0000-4000-8000-000000000003', '2030-01-20T00:00:00Z'),
  ('b8a30000-0000-4000-8000-000000000004', '2030-02-20T00:00:00Z'),
  ('b8a30000-0000-4000-8000-000000000005', '2030-10-08T00:00:00Z')
) fixtures(id, anchor);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
SELECT id, 'b8a50000-0000-4000-8000-000000000001', 1, 0, false, 1
FROM public.subscriptions WHERE client_id = 'b8a20000-0000-4000-8000-000000000001';
UPDATE public.subscriptions SET status = 'active'
WHERE id IN ('b8a30000-0000-4000-8000-000000000001', 'b8a30000-0000-4000-8000-000000000005');

SET LOCAL ROLE service_role;
CREATE FUNCTION pg_temp.action(request_key text, action text, payload jsonb, requested_at timestamptz,
  number text DEFAULT '1', owner uuid DEFAULT 'b8a10000-0000-4000-8000-000000000001')
RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.customer_self_service_apply_subscription_action(
    owner, request_key, ('b8a30000-0000-4000-8000-00000000000' || number)::uuid, action, payload, requested_at
  )->'subscriptionAction';
$$;
RESET ROLE;

SELECT is(pg_temp.action('retention-long-pause', 'pause', '{"pausePreset":"2_months"}', '2030-01-31 00:00:00.125Z')->>'status',
  'applied', 'customer starts a 61-day pause');
SELECT is((SELECT ends_at FROM public.subscription_pause_windows WHERE idempotency_key = 'retention-long-pause'),
  '2030-04-02 00:00:00.125Z'::timestamptz, '61 days from Jan 31 preserve fractional seconds');
-- Assign a stable synthetic window id for a byte-for-byte key witness.
UPDATE public.subscription_pause_windows SET id = '00000000-0000-4000-8000-000000000001'
WHERE idempotency_key = 'retention-long-pause';

INSERT INTO public.subscription_events (id, subscription_id, event_type, payload, occurred_at)
VALUES ('b8a60000-0000-4000-8000-000000000001', 'b8a30000-0000-4000-8000-000000000002',
  'subscription.customer_self_service.pause', '{"action":"pause"}', '2030-01-01Z');
INSERT INTO public.subscription_pause_windows (id, subscription_id, event_id, pause_preset, starts_at, ends_at, idempotency_key)
VALUES
  ('b8a70000-0000-4000-8000-000000000002', 'b8a30000-0000-4000-8000-000000000002', 'b8a60000-0000-4000-8000-000000000001',
    'indefinite', '2030-01-01Z', NULL, 'legacy-pause-2'),
  ('b8a70000-0000-4000-8000-000000000003', 'b8a30000-0000-4000-8000-000000000003', NULL,
    '2_weeks', '2030-01-05Z', '2030-01-19Z', 'legacy-pause-3'),
  ('b8a70000-0000-4000-8000-000000000004', 'b8a30000-0000-4000-8000-000000000004', NULL,
    '2_weeks', '2030-02-14Z', '2030-02-28Z', 'legacy-pause-4');

SELECT throws_ok($$ SELECT pg_temp.action('retention-foreign', 'set_pause_resume_date', '{"mode":"extend"}',
  '2030-01-31Z', '1', 'b8a10000-0000-4000-8000-000000000002') $$,
  'P0001', 'customer_self_service_forbidden', 'foreign customer is refused');
SELECT throws_ok($$ SELECT pg_temp.action('short', 'set_pause_resume_date', '{"mode":"extend"}', '2030-01-31Z') $$,
  'P0001', 'customer_self_service_invalid_idempotency_key', 'short key is refused');
SELECT throws_ok($$ SELECT pg_temp.action('retention-null-at', 'set_pause_resume_date', '{"mode":"extend"}', NULL) $$,
  'P0001', 'customer_self_service_invalid_pause_resume_mode', 'null request time is refused');
SELECT throws_ok($$ SELECT pg_temp.action('retention-mode', 'set_pause_resume_date', '{"mode":"other"}', '2030-01-31Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_mode', 'unsupported mode is refused');
SELECT throws_ok($$ SELECT pg_temp.action('retention-preset', 'set_pause_resume_date', '{"mode":"extend","pausePreset":null}', '2030-01-31Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_preset', 'extend refuses even a null preset');
SELECT throws_ok($$ SELECT pg_temp.action('retention-set-mismatch', 'set_pause_resume_date', '{"mode":"set","pausePreset":"1_month"}', '2030-02-01Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_requires_indefinite', 'set requires an indefinite pause');
SELECT throws_ok($$ SELECT pg_temp.action('retention-extend-mismatch', 'set_pause_resume_date', '{"mode":"extend"}', '2030-01-31Z', '2') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_requires_dated', 'extend requires a dated pause');
SELECT throws_ok($$ SELECT pg_temp.action('retention-future', 'set_pause_resume_date', '{"mode":"extend"}', '2030-01-30Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_window', 'the open pause must already have started to edit its end');

SELECT is(pg_temp.action('retention-set-date', 'set_pause_resume_date', '{"mode":"set","pausePreset":"1_month"}', '2030-01-31Z', '2')->>'status',
  'applied', 'legacy indefinite pause is dated in place');
SELECT results_eq($$
  SELECT pause_preset, ends_at, starts_at, event_id FROM public.subscription_pause_windows
  WHERE id = 'b8a70000-0000-4000-8000-000000000002'
$$, $$ VALUES ('1_month', '2030-02-28Z'::timestamptz, '2030-01-01Z'::timestamptz, 'b8a60000-0000-4000-8000-000000000001'::uuid) $$,
  'set clips month end and keeps the original pause event and start');
SELECT is(pg_temp.action('retention-overdue', 'set_pause_resume_date', '{"mode":"extend"}', '2030-01-22Z', '3')->>'status',
  'applied', 'an overdue open pause can be extended');
SELECT is((SELECT ends_at FROM public.subscription_pause_windows WHERE idempotency_key = 'legacy-pause-3'),
  '2030-02-05Z'::timestamptz, 'overdue extension starts from request time');

-- This processed outbox row represents a reminder sent by the pre-upgrade cadence calculation.
INSERT INTO public.outbox_events (aggregate_type, aggregate_id, event_type, idempotency_key, status, processed_at, payload)
VALUES ('subscription', 'b8a30000-0000-4000-8000-000000000004', 'subscription.pause_reminder_due',
  'subscription_pause_reminder:b8a70000-0000-4000-8000-000000000004', 'processed', '2030-02-26Z',
  '{"pauseEndsAt":"2030-02-28T00:00:00Z","nextDeliveryAt":"2030-03-20T00:00:00Z","resumeAt":"2030-03-20T00:00:00Z"}');

SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-02-26Z')->>'skipped', '1',
  'typed matching legacy end covers the pause after upgrade');
SELECT is(public.subscription_auto_resume_due(100, '2030-02-28Z')->>'resumed', '3',
  'post-upgrade auto-resume handles the in-flight and overdue windows');
SELECT is((SELECT next_cycle_at FROM public.subscriptions WHERE id = 'b8a30000-0000-4000-8000-000000000004'),
  '2030-03-06Z'::timestamptz, 'cutover uses full 14-day shift even though the sent reminder used cadence stepping');
SELECT results_eq($$ SELECT status, payload->>'nextDeliveryAt', payload->>'resumeAt' FROM public.outbox_events
  WHERE event_type = 'subscription.pause_reminder_due' AND aggregate_id = 'b8a30000-0000-4000-8000-000000000004'
$$, $$ VALUES ('processed', '2030-03-20T00:00:00Z', '2030-03-20T00:00:00Z') $$, 'cutover retains the original sent row');
SELECT is(pg_temp.action('retention-set-date', 'set_pause_resume_date', '{"mode":"set","pausePreset":"1_month"}', '2030-03-01Z', '2')->>'status',
  'replayed', 'same date edit replays after auto-resume');
SELECT is(pg_temp.action('retention-set-date', 'set_pause_resume_date', '{"mode":"set","pausePreset":"1_month"}', '2030-03-01Z', '2')->>'eventId',
  (SELECT id::text FROM public.subscription_events WHERE idempotency_key = 'retention-set-date'), 'replayed edit retains event identity');
SELECT throws_ok($$ SELECT pg_temp.action('retention-set-date', 'set_pause_resume_date', '{"mode":"set","pausePreset":"2_weeks"}', '2030-03-01Z', '2') $$,
  'P0001', 'customer_self_service_conflict', 'changed body conflicts after auto-resume');
SELECT throws_ok($$ SELECT pg_temp.action('retention-set-date', 'pause', '{}', '2030-03-01Z', '2') $$,
  'P0001', 'customer_self_service_conflict', 'other action cannot replay a date-edit key');
SELECT throws_ok($$ SELECT pg_temp.action('retention-active-edit', 'set_pause_resume_date', '{"mode":"extend"}', '2030-03-01Z', '2') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_status', 'fresh date edit on active subscription is refused');

SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-04-01Z', interval '21 days')->>'queued', '1',
  'first upcoming end queues once');
SELECT is((SELECT idempotency_key FROM public.outbox_events
  WHERE aggregate_id = 'b8a30000-0000-4000-8000-000000000001' AND event_type = 'subscription.pause_reminder_due'),
  'subscription_pause_reminder:00000000-0000-4000-8000-000000000001:1901318400.125000',
  'reminder identity preserves all fractional epoch bytes');
-- A legacy reminder for the earlier end must coexist with the new identity.
INSERT INTO public.outbox_events (aggregate_type, aggregate_id, event_type, idempotency_key, payload)
VALUES ('subscription', 'b8a30000-0000-4000-8000-000000000001', 'subscription.pause_reminder_due',
  'subscription_pause_reminder:00000000-0000-4000-8000-000000000001', '{"pauseEndsAt":"2030-04-02T00:00:00.125Z"}');
SELECT is(pg_temp.action('retention-extend', 'set_pause_resume_date', '{"mode":"extend"}', '2030-04-01Z')->>'status',
  'applied', 'extends inside reminder dispatch window');
SELECT is(pg_temp.action('retention-extend', 'set_pause_resume_date', '{"mode":"extend"}', '2030-04-01Z')->>'status',
  'replayed', 'replay cannot extend twice');
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-04-01Z', interval '21 days')->>'queued', '1',
  'extended end queues exactly one extra reminder');
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-04-01Z', interval '21 days')->>'queued', '0',
  'extra reminder deduplicates on retry');
SELECT is((SELECT payload->>'resumeAt' FROM public.outbox_events
  WHERE idempotency_key = 'subscription_pause_reminder:00000000-0000-4000-8000-000000000001:1902528000.125000'),
  '2030-05-15T00:00:00.125+00:00', 'extended reminder forecasts the full shifted anchor');

UPDATE public.outbox_events SET payload = '{"pauseEndsAt":"invalid"}'
WHERE idempotency_key = 'subscription_pause_reminder:00000000-0000-4000-8000-000000000001';
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-04-15Z')->>'failed', '1',
  'malformed typed legacy evidence counts as a failed row');
UPDATE public.outbox_events SET payload = '{}' WHERE idempotency_key = 'subscription_pause_reminder:00000000-0000-4000-8000-000000000001';
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-04-15Z')->>'skipped', '1',
  'legacy key without end can coexist with an end-specific row');

SELECT is(public.subscription_auto_resume_due(100, '2030-04-16T01:00Z')->>'resumed', '1', 'extended window resumes once');
SELECT is(public.subscription_auto_resume_due(100, '2030-04-17Z')->>'resumed', '0', 'repeated resume does not double shift');
SELECT is((SELECT next_cycle_at FROM public.subscriptions WHERE id = 'b8a30000-0000-4000-8000-000000000001'),
  '2030-05-15T00:00:00.125Z'::timestamptz, 'resume agrees with the extended reminder date');

SELECT is(pg_temp.action('retention-indefinite', 'pause', '{}', '2030-05-01Z', '1')->>'status',
  'applied', 'omitted preset still opens an indefinite pause');
SELECT is(pg_temp.action('retention-manual', 'resume', '{}', '2030-05-02Z', '1')->>'status',
  'applied', 'indefinite pause still resumes manually');

SELECT throws_ok($$ SELECT pg_temp.action('retention-manual', 'set_pause_resume_date', '{}', '2030-05-03Z') $$,
  'P0001', 'customer_self_service_conflict', 'identical legacy resume payload cannot replay as a date edit');
SELECT throws_ok($$ SELECT pg_temp.action('retention-set-date', 'set_pause_resume_date',
  '{"mode":"set","pausePreset":"1_month"}', '2030-05-03Z', '3') $$,
  'P0001', 'customer_self_service_conflict', 'same date-edit key and body conflict on a different owned subscription');

SELECT is(pg_temp.action('retention-attributed-skip', 'skip_next_cycle',
  '{"survey":{"reasonCode":"example_timing"}}', '2030-05-03Z')->>'status',
  'applied', 'customer skip can carry survey attribution');
SELECT is(pg_temp.action('retention-attributed-slide', 'slide_next_cycle',
  '{"newNextCycleAt":"2030-05-20T00:00:00Z","saveOffer":{"offerId":"calendar","kind":"slide","accepted":true}}',
  '2030-05-04Z')->>'status', 'applied', 'customer slide can carry offer attribution');
SELECT results_eq($$
  SELECT o.cancel_reason_code, o.save_offer_kind
  FROM public.subscription_retention_outcomes o JOIN public.subscription_events e ON e.id = o.event_id
  WHERE e.idempotency_key IN ('retention-attributed-skip', 'retention-attributed-slide')
  ORDER BY e.idempotency_key
$$, $$ VALUES ('example_timing', NULL::text), (NULL, 'slide') $$, 'managed writer persists optional attribution under payload');

UPDATE public.subscriptions SET status = 'paused' WHERE id = 'b8a30000-0000-4000-8000-000000000001';
SELECT throws_ok($$ SELECT pg_temp.action('retention-no-open', 'set_pause_resume_date', '{"mode":"extend"}', '2030-05-05Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_window', 'paused without an open window is refused');
INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, ends_at, resumed_at, idempotency_key)
VALUES
  ('b8a30000-0000-4000-8000-000000000001', '2_weeks', '2030-05-05Z', '2030-05-19Z', NULL, 'retention-superseded'),
  ('b8a30000-0000-4000-8000-000000000001', '2_weeks', '2030-05-06Z', '2030-05-20Z', '2030-05-07Z', 'retention-newer-dated');
SELECT throws_ok($$ SELECT pg_temp.action('retention-old-window', 'set_pause_resume_date', '{"mode":"extend"}', '2030-05-08Z') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_window', 'superseded open window cannot be edited');
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-05-18Z')->>'scanned', '0',
  'superseded open window cannot dispatch a reminder');
SELECT is(public.subscription_auto_resume_due(100, '2030-05-21Z')->>'scanned', '0',
  'a later suspension cannot revive the superseded timer');

SELECT is(pg_temp.action('retention-before-cancel', 'pause', '{"pausePreset":"2_weeks"}', '2030-07-01Z', '2')->>'status',
  'applied', 'dated pause starts before the cancellation');
SELECT is(pg_temp.action('retention-cancel', 'cancel', '{}', '2030-07-02Z', '2')->>'status',
  'applied', 'cancellation records a newer transition');
-- Restore paused status through legal state transitions without opening a new window.
UPDATE public.subscriptions SET status = 'active', ended_at = NULL
WHERE id = 'b8a30000-0000-4000-8000-000000000002';
UPDATE public.subscriptions SET status = 'paused'
WHERE id = 'b8a30000-0000-4000-8000-000000000002';
SELECT ok((SELECT resumed_at IS NULL AND event_id IS NOT NULL FROM public.subscription_pause_windows
  WHERE idempotency_key = 'retention-before-cancel'), 'the old dated window remains open and linked to its pause event');
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-07-14Z')->>'scanned', '0',
  'returning to paused without a new window does not dispatch the cancelled window reminder');
SELECT is(public.subscription_auto_resume_due(100, '2030-07-15Z')->>'scanned', '0',
  'returning to paused without a new window does not revive the cancelled window timer');
SELECT throws_ok($$ SELECT pg_temp.action('retention-edit-after-cancel', 'set_pause_resume_date', '{"mode":"extend"}', '2030-07-14Z', '2') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_window', 'returning to paused without a new window does not allow date edits');

SELECT is(pg_temp.action('retention-unlinked-pause', 'pause', '{"pausePreset":"2_weeks"}', '2030-08-01Z', '3')->>'status',
  'applied', 'dated pause has its original pause event');
UPDATE public.subscription_pause_windows SET event_id = NULL WHERE idempotency_key = 'retention-unlinked-pause';
SELECT is((SELECT private.customer_pause_window_is_current(w) FROM public.subscription_pause_windows w
  WHERE w.idempotency_key = 'retention-unlinked-pause'), false,
  'an open window with a missing event link and a matching pause event is not current');

UPDATE public.subscriptions SET payment_method_kind = NULL, payment_method_ref = NULL
WHERE id = 'b8a30000-0000-4000-8000-000000000001';
INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, ends_at, idempotency_key)
VALUES ('b8a30000-0000-4000-8000-000000000001', '2_weeks', '2030-05-22Z', '2030-06-05Z', 'retention-no-payment');
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-06-04Z')->>'queued', '1',
  'reminders still dispatch when auto-resume payment readiness would refuse the subscription');
SELECT is(public.subscription_auto_resume_due(100, '2030-06-05Z')->>'skipped', '1',
  'auto-resume still refuses the current window without payment readiness');

UPDATE public.subscriptions SET next_cycle_at = '2030-09-10Z' WHERE id = 'b8a30000-0000-4000-8000-000000000004';
SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-tied-first', 'pause', '{"pausePreset":"2_weeks"}', '2030-09-01Z', '4')->>'status',
  'applied', 'first dated pause applies in the transaction');
SELECT is(pg_temp.action('retention-tied-resume', 'resume', '{}', '2030-09-01Z', '4')->>'status',
  'applied', 'customer resumes at the same instant');
SELECT is(pg_temp.action('retention-tied-live', 'pause', '{"pausePreset":"2_weeks"}', '2030-09-01Z', '4')->>'status',
  'applied', 'second dated pause applies at the same instant');
RESET ROLE;

SELECT ok((
  SELECT (old.starts_at, old.created_at) = (live.starts_at, live.created_at)
    AND (resume.occurred_at, resume.created_at) = (live.starts_at, live.created_at)
    AND old.resumed_at = live.starts_at
  FROM public.subscription_pause_windows old
  JOIN public.subscription_pause_windows live ON live.subscription_id = old.subscription_id
  JOIN public.subscription_events resume ON resume.subscription_id = old.subscription_id
  WHERE old.idempotency_key = 'retention-tied-first' AND live.idempotency_key = 'retention-tied-live'
    AND resume.idempotency_key = 'retention-tied-resume'
), 'the closed window, resume event and open window tie on both timestamps');
SELECT results_eq($$
  SELECT w.idempotency_key, private.customer_pause_window_is_current(w)
  FROM public.subscription_pause_windows w
  WHERE w.idempotency_key IN ('retention-tied-first', 'retention-tied-live')
  ORDER BY w.idempotency_key
$$, $$ VALUES ('retention-tied-first', false), ('retention-tied-live', true) $$,
  'the second window is current and the closed window is not');

SET LOCAL ROLE service_role;
SELECT is(public.subscription_dispatch_pause_reminders(100, '2030-09-14Z')->>'queued', '1',
  'the live tied window dispatches a reminder');
SELECT lives_ok($$ SELECT pg_temp.action('retention-tied-edit', 'set_pause_resume_date',
  '{"mode":"extend"}', '2030-09-14Z', '4') $$, 'the live tied window accepts a date edit');
SELECT is(public.subscription_auto_resume_due(100, '2030-09-29Z')->>'resumed', '1',
  'the live tied window auto-resumes at its extended end');
RESET ROLE;
SELECT is((
  SELECT payload->>'pauseWindowId' FROM public.outbox_events
  WHERE aggregate_id = 'b8a30000-0000-4000-8000-000000000004'
    AND event_type = 'subscription.pause_reminder_due' AND payload->>'pauseEndsAt' = '2030-09-15T00:00:00+00:00'
), (SELECT id::text FROM public.subscription_pause_windows WHERE idempotency_key = 'retention-tied-live'),
  'the reminder belongs to the second window');
SELECT results_eq($$
  SELECT idempotency_key, ends_at, resumed_at FROM public.subscription_pause_windows
  WHERE idempotency_key IN ('retention-tied-first', 'retention-tied-live')
  ORDER BY idempotency_key
$$, $$ VALUES
  ('retention-tied-first', '2030-09-15Z'::timestamptz, '2030-09-01Z'::timestamptz),
  ('retention-tied-live', '2030-09-29Z'::timestamptz, '2030-09-29Z'::timestamptz)
$$, 'the edit and auto-resume update only the second window');

-- Only an indefinite pause uses the current-window predicate in the account preview.
SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-tied-indefinite-first', 'pause', '{}', '2030-10-01Z', '5')->>'status',
  'applied', 'first indefinite pause applies in the transaction');
SELECT is(pg_temp.action('retention-tied-indefinite-resume', 'resume', '{}', '2030-10-01Z', '5')->>'status',
  'applied', 'customer resumes the indefinite pause at the same instant');
SELECT is(pg_temp.action('retention-tied-indefinite-live', 'pause', '{}', '2030-10-01Z', '5')->>'status',
  'applied', 'second indefinite pause applies at the same instant');
SELECT is((
  SELECT pause_resume_preview #>> '{2_weeks,nextCycleAt}'
  FROM public.customer_self_service_account_retention(
    'b8a20000-0000-4000-8000-000000000001', ARRAY['b8a30000-0000-4000-8000-000000000005'::uuid], '2030-10-08Z'
  )
), '2030-10-29T00:00:00+00:00', 'account preview includes elapsed time from the live tied indefinite window');
RESET ROLE;

-- Isolate the refusal witness from the chronological control.
INSERT INTO public.subscriptions (id, client_id, cadence_days, currency, status, started_at, next_cycle_at, payment_method_kind, payment_method_ref)
SELECT id, 'b8a20000-0000-4000-8000-000000000001', 28, 'USD', 'active', '2026-09-01Z', '2026-10-08Z', 'card', 'test-payment'
FROM (VALUES ('b8a30000-0000-4000-8000-000000000006'::uuid), ('b8a30000-0000-4000-8000-000000000007'),
  ('b8a30000-0000-4000-8000-000000000008'), ('b8a30000-0000-4000-8000-000000000009'),
  ('b8a30000-0000-4000-8000-00000000000a')) fixtures(id);
INSERT INTO public.subscription_lines (subscription_id, variant_id, qty, sort_order, is_addon, template_version)
SELECT id, 'b8a50000-0000-4000-8000-000000000001', 1, 0, false, 1 FROM public.subscriptions
WHERE id IN ('b8a30000-0000-4000-8000-000000000006', 'b8a30000-0000-4000-8000-000000000007',
  'b8a30000-0000-4000-8000-000000000008', 'b8a30000-0000-4000-8000-000000000009',
  'b8a30000-0000-4000-8000-00000000000a');

CREATE TEMP VIEW _retention_clock_rows AS
SELECT s.id, jsonb_build_object(
  'subscription', to_jsonb(s),
  'windows', (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM public.subscription_pause_windows w WHERE w.subscription_id=s.id),
  'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.subscription_events e WHERE e.subscription_id=s.id),
  'agreements', (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.subscription_price_agreements a WHERE a.subscription_id=s.id)
) AS snapshot
FROM public.subscriptions s;

INSERT INTO public.subscription_events (subscription_id,event_type,occurred_at,idempotency_key)
VALUES ('b8a30000-0000-4000-8000-000000000006','subscription.customer_self_service.cancel',
  now() - interval '1 day','retention-pause-clock-floor');
CREATE TEMP TABLE _retention_before_pause AS
SELECT * FROM _retention_clock_rows WHERE id='b8a30000-0000-4000-8000-000000000006';
SELECT throws_ok($test$
  DO $$ BEGIN
    PERFORM pg_temp.action('retention-stale-pause', 'pause', '{}', now() - interval '2 days', '6');
    RAISE EXCEPTION 'unexpected_pause';
  END $$;
$test$, 'P0001', 'customer_self_service_invalid_pause_request_clock', 'pause refuses before the recorded transition');
SELECT is((SELECT live.snapshot FROM _retention_clock_rows live JOIN _retention_before_pause saved USING (id)),
  (SELECT snapshot FROM _retention_before_pause), 'stale pause leaves the subscription and its side tables unchanged');
DELETE FROM public.subscription_events WHERE idempotency_key='retention-pause-clock-floor';

SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-clock-first', 'pause', '{"pausePreset":"2_weeks"}', '2026-09-10 12:00Z', '6')->>'status',
  'applied', 'the timed pause applies');
SELECT throws_ok($$ SELECT pg_temp.action('retention-clock-stale-cancel', 'cancel', '{}', '2026-09-10 11:57Z', '6') $$,
  'P0001', 'customer_self_service_invalid_pause_request_clock', 'cancel before the open pause refuses');
RESET ROLE;
SELECT is((SELECT status FROM public.subscriptions WHERE id = 'b8a30000-0000-4000-8000-000000000006'),
  'paused', 'stale cancel keeps the subscription paused');
SELECT ok(EXISTS (SELECT 1 FROM public.subscription_pause_windows WHERE idempotency_key = 'retention-clock-first' AND resumed_at IS NULL),
  'stale cancel keeps the timed pause open');
SELECT is((SELECT count(*) FROM public.subscription_events WHERE idempotency_key = 'retention-clock-stale-cancel'),
  0::bigint, 'stale cancel leaves no event');
UPDATE public.subscription_pause_windows SET resumed_at = starts_at WHERE idempotency_key = 'retention-clock-first';

SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-clock-control-pause', 'pause', '{"pausePreset":"2_weeks"}', '2026-09-10 12:00Z', '7')->>'status',
  'applied', 'the chronological control starts a timed pause');
SELECT is(pg_temp.action('retention-clock-new-edit', 'set_pause_resume_date', '{"mode":"extend"}', '2026-09-10 12:05Z', '7')->>'status',
  'applied', 'the newer extension applies');
RESET ROLE;
CREATE TEMP TABLE _retention_before_edit AS
SELECT * FROM _retention_clock_rows WHERE id='b8a30000-0000-4000-8000-000000000007';
SET LOCAL ROLE service_role;
SELECT throws_ok($$ SELECT pg_temp.action('retention-clock-before-window', 'set_pause_resume_date', '{"mode":"extend"}', '2026-09-10 11:59Z', '7') $$,
  'P0001', 'customer_self_service_invalid_pause_resume_window', 'a past-dated edit before the opening refuses as an invalid window');
SELECT throws_ok($$ SELECT pg_temp.action('retention-clock-old-edit', 'set_pause_resume_date', '{"mode":"extend"}', '2026-09-10 12:04Z', '7') $$,
  'P0001', 'customer_self_service_invalid_pause_request_clock', 'an edit newer than the opening but older than the last edit refuses');
RESET ROLE;
SELECT is((SELECT live.snapshot FROM _retention_clock_rows live JOIN _retention_before_edit saved USING (id)),
  (SELECT snapshot FROM _retention_before_edit), 'refused edits leave the subscription and its side tables unchanged');
SELECT is(pg_temp.action('retention-clock-new-edit', 'set_pause_resume_date', '{"mode":"extend"}', '2026-09-10 12:04Z', '7')->>'eventId',
  (SELECT id::text FROM public.subscription_events WHERE idempotency_key = 'retention-clock-new-edit'),
  'the earlier clock still replays the original extension event');
SELECT is((SELECT ends_at FROM public.subscription_pause_windows WHERE idempotency_key = 'retention-clock-control-pause'),
  '2026-10-08 12:00Z'::timestamptz, 'the refused edit and replay preserve the once-extended end');
SELECT is((SELECT count(*) FROM public.subscription_events WHERE idempotency_key = 'retention-clock-old-edit'),
  0::bigint, 'the refused edit leaves no receipt');

SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-clock-cancel', 'cancel', '{}', '2026-09-10 12:06Z', '7')->>'status',
  'applied', 'chronological cancel applies');
-- Roll back an unexpected successful reactivation so the control can still run on the base.
SELECT throws_ok($test$
  DO $$ BEGIN
    PERFORM pg_temp.action('retention-clock-stale-reactivate', 'reactivate', '{"confirmedChargeTiming":true}', '2026-09-10 12:05:30Z', '7');
    RAISE EXCEPTION 'unexpected_reactivation';
  END $$;
$test$, 'P0001', 'customer_self_service_invalid_pause_request_clock', 'the cancel event defeats a clock newer than every window and date edit');
SELECT is(pg_temp.action('retention-clock-reactivate', 'reactivate', '{"confirmedChargeTiming":true}', '2026-09-10 12:07Z', '7')->>'status',
  'applied', 'chronological reactivation applies');
SELECT is(pg_temp.action('retention-clock-indefinite', 'pause', '{}', '2026-09-10 12:08Z', '7')->>'status',
  'applied', 'chronological indefinite pause applies');
SELECT is(public.subscription_auto_resume_due(100, '2026-10-08 12:00Z')->>'resumed', '0',
  'the older timed pause cannot resume over the indefinite pause');
RESET ROLE;
SELECT ok(EXISTS (
  SELECT 1 FROM public.subscription_pause_windows w JOIN public.subscriptions s ON s.id = w.subscription_id
  WHERE w.idempotency_key = 'retention-clock-indefinite' AND w.resumed_at IS NULL AND s.status = 'paused'
), 'the subscription remains paused with its indefinite window open');
SET LOCAL ROLE service_role;
SELECT throws_ok($$ SELECT pg_temp.action('retention-clock-infinity', 'resume', '{}', 'infinity', '7') $$,
  'P0001', 'customer_self_service_invalid_pause_request_clock', 'infinite resume refuses');
SELECT throws_ok($$ SELECT pg_temp.action('retention-clock-null', 'cancel', '{}', NULL, '7') $$,
  '23502', NULL, 'explicit null cancel retains the existing not-null error');
RESET ROLE;

INSERT INTO public.subscription_pause_windows (subscription_id, pause_preset, starts_at, resumed_at, idempotency_key)
VALUES ('b8a30000-0000-4000-8000-000000000008', 'indefinite',
  now() + interval '1 day', now() + interval '1 day', 'retention-future-history');
INSERT INTO public.subscription_events (subscription_id, event_type, occurred_at, idempotency_key)
SELECT 'b8a30000-0000-4000-8000-000000000008', 'subscription.customer_self_service.cancel',
  t, 'retention-nonhistorical-' || ord
FROM unnest(ARRAY[now() + interval '1 day', 'infinity', '-infinity']) WITH ORDINALITY AS times(t, ord);

SET LOCAL ROLE service_role;
SELECT is(pg_temp.action('retention-real-clock-pause', 'pause', '{}', now(), '8')->>'status',
  'applied', 'future and non-finite history allow a pause at transaction time');
SELECT is(pg_temp.action('retention-real-clock-cancel', 'cancel', '{}', now(), '8')->>'status',
  'applied', 'future and non-finite history allow a cancel at transaction time');
RESET ROLE;

INSERT INTO public.subscription_pause_windows (subscription_id,pause_preset,starts_at,resumed_at,idempotency_key,created_at)
VALUES ('b8a30000-0000-4000-8000-000000000009','indefinite',now() - interval '1 day',now() - interval '1 day',
  'retention-infinite-creation-window','infinity');
INSERT INTO public.subscription_events (subscription_id,event_type,occurred_at,idempotency_key,created_at)
VALUES ('b8a30000-0000-4000-8000-00000000000a','subscription.customer_self_service.cancel',now() - interval '1 day',
  'retention-infinite-creation-event','infinity');
SET LOCAL ROLE service_role;
SELECT lives_ok($$ SELECT pg_temp.action('retention-pause-ignore-window', 'pause', '{}', now() - interval '2 days', '9') $$,
  'a historical window with infinite created_at does not raise the floor');
SELECT lives_ok($$ SELECT pg_temp.action('retention-pause-ignore-event', 'pause', '{}', now() - interval '2 days', 'a') $$,
  'a historical event with infinite created_at does not raise the floor');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
