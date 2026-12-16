-- pgTAP: hardened managed job-ledger v3 finish guard, bounded prune, and runtime identity parity.
BEGIN;
SELECT plan(19);

-- 1. Partial composite index for latest-run protection and pruning exists.
SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_indexes
     WHERE schemaname = 'public'
       AND tablename = 'platform_job_runs'
       AND indexname = 'idx_platform_job_runs_prune_keep'
  ),
  'idx_platform_job_runs_prune_keep exists on public.platform_job_runs');

-- Prepare clean ledger state inside this rolled-back transaction.
UPDATE public.platform_job_controls
   SET enabled = true,
       lease_owner = NULL,
       lease_token = NULL,
       lease_until = NULL,
       lease_expires_at = NULL,
       last_run_id = NULL
 WHERE job_name = 'accounting-invoice-issue';

UPDATE public.platform_job_controls
   SET lease_owner = NULL,
       lease_token = NULL,
       lease_until = NULL,
       lease_expires_at = NULL,
       last_run_id = NULL
 WHERE last_run_id IS NOT NULL OR lease_token IS NOT NULL;

DELETE FROM public.platform_job_runs;

-- 2-4. platform_finish_job_run_v3 returns false and preserves lease_token when trigger_kind IS NULL.
INSERT INTO public.platform_job_runs (
  id, job_name, status, trigger_source, trigger_kind, invocation_source, lease_owner, started_at
) VALUES (
  '11111111-1111-4111-8111-111111111111'::uuid,
  'accounting-invoice-issue',
  'running',
  'legacy_cron',
  NULL,
  NULL,
  'legacy_worker',
  now() - interval '1 minute'
);

UPDATE public.platform_job_controls
   SET lease_owner = 'legacy_worker',
       lease_token = '11111111-1111-4111-8111-111111111111'::uuid,
       lease_expires_at = now() + interval '5 minutes'
 WHERE job_name = 'accounting-invoice-issue';

SET LOCAL ROLE service_role;
SELECT ok(
  NOT public.platform_finish_job_run_v3(
    'accounting-invoice-issue',
    '11111111-1111-4111-8111-111111111111'::uuid,
    'success',
    1,
    1,
    NULL,
    NULL,
    '{}'::jsonb
  ),
  'v3 finish returns false for trigger_kind IS NULL run');
RESET ROLE;

SELECT is(
  (SELECT lease_token FROM public.platform_job_controls WHERE job_name = 'accounting-invoice-issue'),
  '11111111-1111-4111-8111-111111111111'::uuid,
  'lease_token preserved when finish_v3 rejects NULL trigger_kind');

SELECT is(
  (SELECT status FROM public.platform_job_runs WHERE id = '11111111-1111-4111-8111-111111111111'::uuid),
  'running',
  'trigger_kind IS NULL row remains running');

-- 5-6. Normal v3 claim + finish_v3 still returns true and clears lease_token.
UPDATE public.platform_job_controls
   SET lease_owner = NULL,
       lease_token = NULL,
       lease_until = NULL,
       lease_expires_at = NULL
 WHERE job_name = 'accounting-invoice-issue';

DELETE FROM public.platform_job_runs;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _v3_claim AS
SELECT * FROM public.platform_claim_job_run_v3(
  'accounting-invoice-issue', 'worker', 'node_worker', 60, '{}'::jsonb);
SELECT ok(
  public.platform_finish_job_run_v3(
    'accounting-invoice-issue',
    (SELECT run_id FROM _v3_claim),
    'success',
    2,
    1,
    NULL,
    NULL,
    '{"ok":true}'::jsonb
  ),
  'v3 finish releases acquired v3 lease');
RESET ROLE;

SELECT is(
  (SELECT lease_token FROM public.platform_job_controls WHERE job_name = 'accounting-invoice-issue'),
  NULL::uuid,
  'v3 finish clears lease_token for trigger_kind IS NOT NULL row');

-- 7-13. platform_job_runs_prune protects latest success and latest failed per job and deletes older runs in batches.
UPDATE public.platform_job_controls
   SET last_run_id = NULL,
       lease_token = NULL
 WHERE job_name = 'accounting-invoice-issue';

DELETE FROM public.platform_job_runs;

INSERT INTO public.platform_job_runs (
  id, job_name, status, trigger_source, trigger_kind, invocation_source, started_at, finished_at
) VALUES
  ('22222222-2222-4222-8222-222222222201'::uuid, 'accounting-invoice-issue', 'success', 'node_worker', 'worker', 'node_worker', now() - interval '65 days', now() - interval '65 days'),
  ('22222222-2222-4222-8222-222222222202'::uuid, 'accounting-invoice-issue', 'success', 'node_worker', 'worker', 'node_worker', now() - interval '60 days', now() - interval '60 days'),
  ('22222222-2222-4222-8222-222222222203'::uuid, 'accounting-invoice-issue', 'failed',  'node_worker', 'worker', 'node_worker', now() - interval '64 days', now() - interval '64 days'),
  ('22222222-2222-4222-8222-222222222204'::uuid, 'accounting-invoice-issue', 'failed',  'node_worker', 'worker', 'node_worker', now() - interval '59 days', now() - interval '59 days'),
  ('22222222-2222-4222-8222-222222222205'::uuid, 'accounting-invoice-issue', 'skipped', 'node_worker', 'worker', 'node_worker', now() - interval '63 days', now() - interval '63 days');

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _prune_batch_1 AS
SELECT * FROM public.platform_job_runs_prune(30, 1, ARRAY[]::uuid[]);
CREATE TEMP TABLE _prune_batch_2 AS
SELECT * FROM public.platform_job_runs_prune(30, 100, ARRAY[]::uuid[]);
RESET ROLE;

SELECT is((SELECT deleted_count FROM _prune_batch_1), 1, 'prune respects batch limit on oldest eligible run');
SELECT is((SELECT remaining_eligible FROM _prune_batch_1), 2, 'prune reports exact remaining_eligible after batch 1');
SELECT is((SELECT deleted_count FROM _prune_batch_2), 2, 'prune removes remaining eligible old runs');
SELECT is((SELECT remaining_eligible FROM _prune_batch_2), 0, 'prune reports zero remaining_eligible after full drain');

SELECT ok(
  EXISTS (SELECT 1 FROM public.platform_job_runs WHERE id = '22222222-2222-4222-8222-222222222202'::uuid),
  'prune protects latest success run per job');
SELECT ok(
  EXISTS (SELECT 1 FROM public.platform_job_runs WHERE id = '22222222-2222-4222-8222-222222222204'::uuid),
  'prune protects latest failed run per job');
SELECT ok(
  NOT EXISTS (
    SELECT 1
      FROM public.platform_job_runs
     WHERE id IN (
       '22222222-2222-4222-8222-222222222201'::uuid,
       '22222222-2222-4222-8222-222222222203'::uuid,
       '22222222-2222-4222-8222-222222222205'::uuid
     )
  ),
  'prune deletes older success, failed, and skipped runs');

-- 14-17. platform_runtime_identity_matches single-statement semantics.
DELETE FROM public.platform_runtime_identity;

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _id_unseeded AS
SELECT * FROM public.platform_runtime_identity_matches('prod-primary', 'production', 'shop.example.com');
RESET ROLE;
SELECT is((SELECT status FROM _id_unseeded), 'unseeded', 'runtime_identity_matches returns unseeded when no active row exists');

INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active)
VALUES ('prod-primary', 'production', 'shop.example.com', true);

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _id_matched AS
SELECT * FROM public.platform_runtime_identity_matches('prod-primary', 'production', 'SHOP.EXAMPLE.COM');
CREATE TEMP TABLE _id_mismatch AS
SELECT * FROM public.platform_runtime_identity_matches('prod-primary', 'production', 'other.example.com');
RESET ROLE;

SELECT ok(
  (SELECT matched AND status = 'matched' AND active_count = 1 FROM _id_matched),
  'runtime_identity_matches matches single active row case-insensitively on host');
SELECT ok(
  (SELECT (NOT matched) AND status = 'mismatch' AND active_count = 1 FROM _id_mismatch),
  'runtime_identity_matches reports mismatch for wrong host');

INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active)
VALUES ('prod-secondary', 'production', 'shop2.example.com', true);

SET LOCAL ROLE service_role;
CREATE TEMP TABLE _id_ambiguous AS
SELECT * FROM public.platform_runtime_identity_matches('prod-primary', 'production', 'shop.example.com');
RESET ROLE;

SELECT ok(
  (SELECT (NOT matched) AND status = 'ambiguous' AND active_count = 2 FROM _id_ambiguous),
  'runtime_identity_matches reports ambiguous when multiple active rows exist');

-- 18-19. Execute ACLs remain restricted strictly to service_role.
SELECT ok(
  has_function_privilege('service_role', 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.platform_job_runs_prune(integer,integer,uuid[])', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.platform_runtime_identity_matches(text,text,text)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.platform_job_runs_prune(integer,integer,uuid[])', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.platform_runtime_identity_matches(text,text,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_job_runs_prune(integer,integer,uuid[])', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_runtime_identity_matches(text,text,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.platform_job_runs_prune(integer,integer,uuid[])', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.platform_runtime_identity_matches(text,text,text)', 'EXECUTE'),
  'service_role executes hardened ledger RPCs while PUBLIC, anon, and authenticated are revoked');

SELECT ok(
  NOT EXISTS (
    SELECT 1
      FROM pg_roles AS r
     WHERE r.rolname = 'openlup_mcp_reader'
       AND (
         has_function_privilege(r.oid, 'public.platform_finish_job_run_v3(text,uuid,text,integer,integer,text,text,jsonb)'::regprocedure, 'EXECUTE')
         OR has_function_privilege(r.oid, 'public.platform_job_runs_prune(integer,integer,uuid[])'::regprocedure, 'EXECUTE')
         OR has_function_privilege(r.oid, 'public.platform_runtime_identity_matches(text,text,text)'::regprocedure, 'EXECUTE')
       )
  ),
  'openlup_mcp_reader cannot execute hardened ledger RPCs');

SELECT * FROM finish();
ROLLBACK;
