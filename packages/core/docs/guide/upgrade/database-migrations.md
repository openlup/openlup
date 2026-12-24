# Upgrade the database

Apply your selected packages' database changes without altering installed
history or application data. Check compatibility before applying a forward.

## Follow the additive forward path

Append forwards in catalogue order. Preserve the baseline and every applied
unit without splitting, renaming, reordering or editing them. Never relabel
old SQL as new. Fresh installs apply the baseline first. Matching installs
apply only pending forwards. The runner offers no down migrations.

The catalogue pins each file's canonical path and SHA-256. Before applying
SQL, the runner rejects missing or unlisted files, duplicate identities,
changed bytes and any history that differs from the selected prefix by path,
digest or position. Repair with a compatible forward that preserves the prefix.

Release admission allows bounded object creation, table additions and literal,
idempotent seeds. It rejects destructive operations, renames, schema moves,
ownership transfers, writes to the application-owned `app` schema, procedural
or dynamic SQL and unsupported expressions. Verify application compatibility
and installed history separately. Other changes need their own compatibility
path.

For an application-owned chain, compare its schema and applied identities with
the selected catalogue and prepare compatible forwards. Use the package baseline
for new installs. The runner refuses mismatched ledgers.

If your application already owns equivalent retention or mixed-VAT migrations,
do not apply OpenLup's forwards on top of them without reconciliation. Compare
applied identities, SQL definitions and data behaviour, then rehearse a compatible
forward in your own chain on a restored copy. Preserve the existing ledger and
verify the resulting capabilities before enabling the matching package code.

## Enable mixed VAT in managed checkout

For applications using this repository's managed Supabase chain, apply
`supabase/migrations/20261202180000_managed_mixed_vat_orders.sql` and
`supabase/migrations/20261206140000_managed_promoted_mixed_vat_orders.sql`
before opting in. Pass a `resolveLineTaxProfile` that selects a profile from
the catalog item. Include the fallback `taxProfile` and every profile the
resolver can return in `supportedTaxProfiles`.

Storefront drafts and invoices allocate order discounts across lines by largest
remainder with ties broken by input order, then split charged delivery across
VAT rates in proportion to effective post-discount item gross (falling back to
catalog gross when merchandise is fully discounted), with any spare minor unit
assigned by largest remainder and then lower VAT rate. Mixed-rate drafts allow
`order_total` and `shipping` discounts and refuse untargeted `line` discounts.
After applying the second migration, pass `mixedVatOrderDiscounts: "allocate"`
to `createDbBackedCommerceQuotePort` so quotes carry `order_total` discounts on
mixed-rate carts. The default, `"refuse"`, keeps the 1.6.0 refusal
`mixed_vat_order_discount_unsupported` for an order-draft writer that does not
store this allocation.
A mixed-rate renewal must omit shipping totals entirely and have zero order
discount.

## Upgrade managed pause and retention

Apply `supabase/migrations/20261202180001_subscription_retention.sql` before
deploying the managed date-edit command and presenting the added pause option.
The customer can date an open indefinite pause or extend a dated pause. Any
existing pause can still be resumed manually. Managed timed auto-resume shifts
the prior renewal anchor by the full pause window and floors the result at
execution time. Upcoming reminder dates use that shift with the scheduled end
as their floor. The job keeps its existing payment and renewal requirements.
Operator pause via `customer_support_apply_subscription_action_v1` also accepts
`2_months` (61 days) through the shared managed preset helper. The operator
BFF and admin UI continue to offer `2_weeks`, `1_month`, and `indefinite`.

An open pause window with a NULL `event_id` and a pause event at or after the
window's start is unsupported data. The current-window check breaks timestamp
ties using row creation time. Reminder dispatch, timed auto-resume, and date
edits treat that window as no longer current.

A reminder already sent for a pause in flight at upgrade can show a date
calculated by cadence stepping. When auto-resume runs after upgrade it uses the
shifted anchor. The migration keeps the earlier reminder and never queues a
replacement for an unchanged end with a matching typed legacy `pauseEndsAt`.
A later date edit gives the new end its own reminder identity.

Then apply `supabase/migrations/20261202180004_managed_retention_pause_ties.sql`.
A pause reopened at the same instant its predecessor closed remains current.
A malformed legacy reminder date counts as a failure only for the matching
window. Dispatch continues for other windows.

Managed account responses may include optional `retention` nudges and a
`pauseResumePreview` with dates per preset. Older responses and missing
forecasts remain valid. Attributed skip, slide and resize events and all date
edits enter `subscription_retention_outcomes`. The two existing analytics
views read the expanded source with unchanged predicates and the same reader
permissions.

## Upgrade native pause and retention

Apply `db/platform/migrations/20261202180002_subscription_retention.sql` through
its packaged Platform projection before deploying the matching commands and
notice worker. Native customer pauses accept `2_months` for 61 days alongside
configured week and calendar-month terms. A customer can date the current
indefinite pause or extend a dated pause by 14 days from its end or the request
instant, whichever is later. The same actor and command key replay the stored
receipt after auto-resume. A corrected date edit can reuse the key from an
invalid request because the command stores a receipt only after an edit applies.
The native save-offer acceptor retains its three presets.
When a pause save offer is configured for `2_months`, the starter warns whether
it uses an allowed fallback or the pause offer is unavailable.

Auto-resume shifts the anchor once for the current window and retains the native
payment and delivery requirements. Native reminder keys include the scheduled
end as fractional epoch text. Matching typed legacy evidence covers that end.
Matching untyped legacy event or ledger evidence covers an unedited window.
A malformed legacy end counts as a failure for its window and other windows
continue through dispatch. Prior reminder rows stay in place. Attributed skips,
slides, resizes and date edits enter the existing outcomes view under its
existing reader permissions.

## Upgrade the pause request clock after 1.9.0

For the first package set after 1.9.0, apply the forward for your installation.

In the managed chain, apply
`supabase/migrations/20261207140003_subscription_pause_request_clock.sql`
to refuse fresh pause lifecycle requests whose effective time and transaction
creation time sort before a recorded pause window or pause lifecycle event.
Only history with finite effective and creation timestamps contributes to the
ordering check. The effective timestamp must be at or before the database
transaction clock. The subscription lock orders concurrent
writes. In READ COMMITTED, a waiting request sees committed pause history in a
fresh statement. In REPEATABLE READ and SERIALIZABLE, a concurrent lifecycle
change, including a date-only edit, can raise PostgreSQL's serialization
failure (`40001`) and require a transaction retry. An idempotent retry still
returns the original event. Managed payment-recovery redemption continues to
resume an expired dunning case using the database transaction clock.

Managed self-service SQL returns `customer_self_service_invalid_pause_request_clock`
for stale or infinite request clocks. An omitted clock defaults to transaction
time. Explicit SQL `NULL` still follows the entry point's validation. A date
edit returns `customer_self_service_invalid_pause_resume_mode`, and an eligible
direct cancel fails its timestamp's `NOT NULL` constraint. Operator SQL defaults
`NULL` to transaction time and reports the delegated clock refusal as
`invalid_pause_request_clock`.

Apply `db/platform/migrations/20261207140002_subscription_pause_request_clock.sql`
through its packaged Platform projection. It adds the same ordering check to
command and direct lifecycle writes, including after a recorded dunning
exhaustion. Closed windows and previous date edits also contribute to the
ordering floor.
Exact timestamp ties still apply. The native command port and pause offer
acceptor report stale requests as `subscription_command_stale_request_clock`.
Native command SQL rejects a `NULL` or infinite clock as
`subscription_command_invalid_input`. Native operator SQL defaults `NULL` to
transaction time and maps a stale command to `invalid_pause_request_clock`.
Timed auto-resume still uses its job clock, and dunning events still use the
observed payment timestamps.

## Upgrade native stock-wait scheduling

Apply `20261207140005_subscription_stock_wait_job_limits.sql` before restarting
the native renewal job. Each run uses the configured batch size separately
for selection and for closing superseded unpaid waits. A wait locked by another
transaction remains eligible for a later run while other waits and normal due
renewals can progress.

If your installation uses a custom renewal runtime role with explicit grants,
grant it execute on `subscription_stock_wait_job_candidates(integer,timestamptz)`
and `subscription_stock_wait_job_close_stale(integer,timestamptz)`.

## Select the complete catalogue

Use `createPlatformPostgresMigrationRunner` from `@openlup/platform/migrations`.
The complete catalogue and SQL resolve within the installed package without a
source checkout. Install the optional `pg` peer. Without it, `legacy` reports
`OPENLUP_E_PEER_MISSING` and qualified installs report the module-loading error.

Supply an explicit `installation` selection: `legacy`, `qualified-v2` or
`qualified-admin`, with the selected profile's role bindings. Omitting it
refuses with `platform migration installation is required`. Keep the
generation that owns your installed history; selecting another generation
does not convert it. Provision the matching host roles and use a direct
PostgreSQL connection that retains one session for the migration operation.
Both qualified selections accept `roleMode: "installer-managed"` or
`"operator-provisioned"`, with `migrationLogin`, `bootstrapLogin` and
`runtimeLogin`. The restricted `qualified-admin` selection also requires
`restoreLogin` and, in operator-provisioned mode, a distinct `operatorLogin`.
The privileged `qualified-v2` selection permits an optional restore login.
Provision the migration, bootstrap, runtime and any required restore or operator
logins before invoking the runner. The [connection role guidance](../how-to/operate/connect-postgresql.md#assign-connections-by-work)
describes the prerequisites.

For a `qualified-v2` plan containing the catalogue publication forward,
installer-managed mode creates `openlup_catalog_publication` automatically.
In operator-provisioned mode, create that login before applying the forward.
Use `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
with no memberships or owned objects. The forward assigns its catalogue grants
and policies. Supply a private credential to the catalogue host connection
when enabling it. The demonstration installer manages the credential with
`./lifecycle up`. If the runner reports `catalog_publication_login_missing`,
restore the restricted login and its reviewed grants from the installation
before starting the host.

The factory also accepts a `poolFactory`, a custom `catalog` reader, its `root`
and a `catalogProjectionPayload` callback. These are trusted host inputs. A
custom pool factory owns startup options and pool lifetime; a custom catalogue
does not bypass manifest or history checks. Use the lower-level
`createPostgresMigrationRunner` when supplying the complete source/options API.
Imports perform no installation; call the returned methods explicitly.

Before a fresh `legacy` installation, `inspectLegacyPostgresInstallRoles` from
`@openlup/platform/lifecycle` reads the legacy bootstrap's role prerequisites
through a query handle you supply and reports blockers such as
`legacy_bootstrap_requires_superuser`. Even `rolePrerequisitesMet: true` does not establish
install readiness, runtime grants, pooling or host support; the helper only
reads, creates no role or schema and runs no installer.

Module descriptors list subsets of the SQL. Install the full selected
catalogue with its dependencies and preserve its prefix.

`JOB_RUN_LEDGER_MIGRATIONS` lists the base ledger and claim/finish replacements.
Use those assets in your complete chain or use the catalogue that defines them.
Applying both attempts to recreate functions and fails. Importing
`@openlup/platform/job-ledger` applies no SQL.

## Reconcile stale native renewals

If this renewal forward is pending on your installation, start this checklist before applying it. It applies to installations upgrading from Platform 1.0.0 through 1.4.x. Keep verified payment and fulfillment evidence intake available throughout.

1. **Pause and drain renewal snapshot building (including builds that graduate a subscription's terms), renewal claim creation, renewal and retry dispatch, and template-edit acceptance before applying the forward.** Stop new builds and claims from mounted and custom callers, including direct callers. Wait until in-flight build and claim-creating transactions have committed or rolled back. An RPC returning inside an open transaction does not complete the drain. Stop acceptance on every template-edit route and drain its open transactions. Keep builds, claims and edit acceptance paused through forward commit. Stop new sends at the shared provider execution boundary and drain all in-flight sends there, including callers already past local preparation. Keep verified payment and fulfillment intake available throughout. Defer independent lifecycle changes that affect schedules or eligibility, including manual and timed resume and reactivation, for the affected population through cutover. Drain any in-flight reactivation before the forward. Run the forward separately from owner maintenance or restore that can change the captured rows or their schema. Authorized reconciliation and verified evidence remain available.
2. Apply the bundled PostgreSQL forward and confirm it in the ledger. Before the first cut or repair, pause and drain independent table rewrites, truncation and relevant DDL on the relations the checks use, and replacement creation and other independent shipment-lineage changes for the affected population. Keep these fences through resume. Continue accepting verified evidence for existing shipments.
3. In `auto_align`, verify each live arrival route using its actual writer, row visibility, enabled trigger and `READ COMMITTED` write transaction. Exercise an eligible late arrival on the same installation profile. Include direct, inherited, owner and owner-executed command routes. Bring a qualified route up before switching traffic away from an unqualified one. Drain transactions admitted through the old authority or transaction context. An unresolved route blocks resume.
4. Run both read-only checks on one authorized primary connection with complete visibility. Use the shared ownership predicate in both statements. Record the cut, operation IDs and affected subscription IDs in the restricted upgrade record. Evidence committed before the first read is visible. Later ordinary commits appear on a rerun. Errors, incomplete visibility or a broken fence invalidate the run.
5. Re-read live state. Use subscription and inventory owners for unprepared work and stock waits. Use verified readback, webhook replay, settlement or authorized closure for payment work. Preserve frozen money and artifact identity. Use the payment recovery owner for retries and incomplete handoffs. Resolve any occupying work before the installation-owner schedule repair. Reopening or completing a handoff can leave a row chargeable.
6. Keep effective roles, grants, memberships, ownership, trigger configuration, transaction context, route bindings and alignment mode stable from qualification through resume. If a fence changes, restore it, requalify where applicable and take a new cut. **Immediately before resuming dispatch**, confirm zero alignment rows and no billing row with a reason other than `provider_state_open_after_cancellation`. Resume through the ordinary scheduler.

A verified webhook committed before the first read is visible in the report.
A later commit leaves the earlier state visible. The forward records historical
billing claims with a stale accepted version or no usable template version
(`unknown_provenance`).
Claims that were current at the forward and new claims use the price frozen at
claim. Later accepted edits apply to later cycles.

With the forward installed, the node-postgres renewal rail refuses a first claim with `subscription_renewal_snapshot_stale`
when the snapshot carries version evidence that proves it stale. Bare legacy
claims without build-version evidence are admitted as before. Custom legacy
callers get the same protection by locking the subscription row before
building the snapshot and holding that lock through the claim in the same
transaction. Re-read and rebuild the snapshot on the stale refusal.

### Shared renewal ownership predicate

Copy this SQL fragment verbatim into both marked positions in the read-only
checks. It excludes native v3 work using the operation, schedule, and delivery
lineage bound by each statement.

```sql
NOT EXISTS (
  SELECT 1
  FROM ownership_subjects subject
  WHERE subject.contract_version = 'platform.subscription.renewal.v3'
     OR EXISTS (
       SELECT 1
       FROM public.subscription_cycle_occurrences x
       WHERE x.subscription_id = subject.subscription_id
         AND x.client_id = subject.client_id
         AND x.rail = 'v3'
         AND (
           (subject.check_current AND x.is_current)
           OR EXISTS (
             SELECT 1 FROM public.subscription_cycle_generations g
             WHERE g.operation_id = subject.operation_id AND g.cycle_key = x.cycle_key
           )
           OR EXISTS (
             SELECT 1 FROM public.subscription_cycle_delivery_assignments a
             WHERE a.obligation_ref = subject.order_id
               AND x.cycle_key IN (a.assigned_cycle_key, a.marker_cycle_key)
           )
           OR EXISTS (
             SELECT 1 FROM public.subscription_cycle_preparations p
             WHERE p.cycle_id = subject.cycle_id AND p.order_id = subject.order_id
               AND p.cycle_key = x.cycle_key
           )
         )
     )
)
```

### Run the read-only checks

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;

SELECT pg_current_snapshot()::text AS cut_snapshot,
       statement_timestamp() AS cut_statement_started_at;

WITH roots AS MATERIALIZED (
  SELECT o.*, s.status AS subscription_status, s.next_cycle_at,
         cohort.unknown_provenance
  FROM public.subscription_renewal_upgrade_cohort cohort
  JOIN public.subscription_renewal_operations o ON o.id = cohort.renewal_operation_id
  JOIN public.subscriptions s ON s.id = o.subscription_id
  CROSS JOIN LATERAL (
  WITH ownership_subjects(subscription_id, client_id, contract_version, operation_id, cycle_id, order_id, check_current) AS (
    SELECT s.id, s.client_id, o.cycle_snapshot->>'contractVersion',
           o.id, booked_order.subscription_cycle_id, booked_order.id, false
    FROM (VALUES (o.id)) operation(id)
    LEFT JOIN public.subscription_cycles booked_cycle ON booked_cycle.renewal_operation_id = operation.id
    LEFT JOIN public.commerce_settlement_intents linked_intent ON linked_intent.renewal_operation_id = operation.id
    LEFT JOIN public.subscription_retry_obligations linked_retry ON linked_retry.renewal_operation_id = operation.id
    LEFT JOIN public.commerce_orders booked_order ON booked_order.renewal_operation_id = operation.id
      OR booked_order.subscription_cycle_id = booked_cycle.id
      OR booked_order.id IN (linked_intent.order_id, linked_retry.order_id)
  )
  SELECT
/* Paste the shared renewal ownership predicate here. */
) ownership(is_legacy)
  WHERE ownership.is_legacy
), financial AS (
  SELECT o.id, o.state, o.attempt_prepared_at, o.external_attempt_acknowledged_at,
         o.cycle_snapshot->>'settlementChannelKey' AS channel, i.channel_key AS intent_channel,
         r.id AS retry_id, r.state AS retry_state, r.retry_attempt, r.attempt_sequence,
         r.next_retry_at, r.renewal_quarantined_until, prep.id AS prepare_receipt_id,
         failure.id AS failure_receipt_id, d.id AS case_id, d.status AS case_status,
         d.retry_attempt AS case_rung,
         c.id AS cycle_id, c.status AS cycle_state, ord.id AS order_id, ord.status AS order_state,
         i.id AS intent_id, i.status AS intent_state, ps.status AS provider_state,
         pa.id AS provider_attempt_id, pa.status AS provider_attempt_state,
         COALESCE(pa.provider_attempt_id, pa.provider_session_id) IS NOT NULL AS provider_has_remote_reference,
         open_attempts.unresolved_provider_attempts,
         sim.id AS simulator_attempt_id, sim.state AS simulator_attempt_state,
         COALESCE(exact_provider.id, exact_sim.id) AS retry_attempt_id,
         COALESCE(exact_provider.status, exact_sim.state) AS retry_attempt_state,
         COALESCE(exact_provider.provider_attempt_id, exact_provider.provider_session_id) IS NOT NULL AS retry_has_remote_reference,
         (ord.id IS NULL OR ord.status = 'pending_payment') AS payable,
         (i.id IS NULL OR i.status IN ('created', 'failed')) AS unsettled,
         (ps.status NOT IN ('succeeded','cancelled','refunded','partially_refunded','disputed')) AS provider_open,
         CASE
           WHEN failure.id IS NULL AND (o.attempt_prepared_at IS NULL OR i.status IS DISTINCT FROM 'failed') THEN NULL
           WHEN d.id IS NULL THEN 'case_missing'
           WHEN d.retry_attempt < COALESCE(r.retry_attempt, 1) THEN 'case_behind'
           WHEN d.retry_attempt = r.retry_attempt AND failure.input ? 'paymentAttemptId'
             AND (failure.input->>'paymentAttemptId') IS DISTINCT FROM attribution.failed_payment_attempt_id::text
             THEN 'case_attribution_conflict'
           WHEN r.id IS NOT NULL AND r.case_id IS DISTINCT FROM d.id THEN 'case_binding_conflict'
           ELSE 'recorded'
         END AS failure_handoff
  FROM roots o
  LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id = o.id
  LEFT JOIN public.subscription_cycles owned_cycle ON owned_cycle.renewal_operation_id = o.id
  LEFT JOIN public.commerce_settlement_intents direct_intent ON direct_intent.renewal_operation_id = o.id
  LEFT JOIN public.commerce_orders ord ON ord.renewal_operation_id = o.id
    OR ord.subscription_cycle_id = owned_cycle.id OR ord.id IN (direct_intent.order_id, r.order_id)
  LEFT JOIN public.subscription_cycles c ON c.id = COALESCE(ord.subscription_cycle_id, owned_cycle.id, r.cycle_id)
  LEFT JOIN public.commerce_settlement_intents i ON i.order_id = ord.id
  LEFT JOIN public.payment_provider_states ps ON ps.id = i.id
  LEFT JOIN public.payment_provider_attempts pa ON pa.id = ps.active_attempt_id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('id', a.id, 'status', a.status,
      'has_remote_reference', COALESCE(a.provider_attempt_id, a.provider_session_id) IS NOT NULL)
      ORDER BY a.id) AS unresolved_provider_attempts
    FROM public.payment_provider_attempts a
    WHERE a.settlement_intent_id = i.id AND a.status IN ('created','sent_to_provider','requires_action','processing')
  ) open_attempts ON true
  LEFT JOIN public.payment_simulator_attempts sim ON sim.settlement_intent_id = i.id AND sim.is_active
  LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id = r.id
    AND prep.kind = 'prepare' AND prep.attempt_sequence = r.attempt_sequence AND r.state = 'prepared'
  LEFT JOIN public.subscription_retry_receipts failure ON failure.obligation_id = r.id
    AND failure.kind = 'failure' AND failure.attempt_sequence = r.retry_attempt - 1
  LEFT JOIN public.subscription_dunning_cases d ON d.cycle_id = c.id
  LEFT JOIN public.payment_dunning_case_attribution attribution ON attribution.case_id = d.id
  LEFT JOIN public.payment_provider_attempts exact_provider ON exact_provider.settlement_intent_id = i.id
    AND i.id = r.settlement_intent_id AND prep.input->>'paymentIntentId' = i.id::text
    AND exact_provider.idempotency_key = prep.input->>'idempotencyKey'
    AND exact_provider.request_payload->>'providerIdempotencyKey' = prep.input->>'providerIdempotencyKey'
    AND exact_provider.request_payload->>'providerRequestFingerprint' = prep.input->>'providerRequestFingerprint'
  LEFT JOIN public.payment_simulator_attempts exact_sim ON exact_sim.settlement_intent_id = i.id
    AND i.id = r.settlement_intent_id AND prep.input->>'paymentIntentId' = i.id::text
    AND exact_sim.request_key = prep.input->>'idempotencyKey'
    AND exact_sim.request_fingerprint = prep.input->>'providerRequestFingerprint'
), stock AS (
  SELECT o.id, w.id AS stock_wait_id, w.state AS stock_wait_state,
         a.id AS reservation_id, a.status AS reservation_state,
         (o.state = 'reserved' AND a.status = 'held'
           AND a.operation_fingerprint = o.operation_fingerprint) AS held_reservation,
         (o.state = 'refused' AND o.terminal_reason IN ('inventory_unavailable','reservation_expired')
           AND (w.id IS NULL OR (w.state IN ('waiting','stock_secured') AND w.identity_key = o.identity_key
             AND w.fingerprint = o.operation_fingerprint AND w.cycle_snapshot = o.cycle_snapshot))
           AND (a.id IS NULL OR (a.operation_fingerprint = o.operation_fingerprint AND a.source_key = o.cycle_snapshot->>'stockSourceKey'
             AND (a.status IN ('expired','released') OR (a.status = 'held' AND w.state = 'stock_secured'))))
           AND o.external_attempt_acknowledged_at IS NULL
           AND ((o.subscription_status = 'active' AND public.subscription_stock_wait_frozen(o.subscription_id, o.scheduled_at) IS NOT NULL)
             OR (o.subscription_status = 'paused' AND w.state IN ('waiting','stock_secured') AND w.scheduled_at = o.next_cycle_at
               AND o.attempt_prepared_at IS NULL AND o.external_attempt_acknowledged_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM financial f WHERE f.id = o.id
                 AND COALESCE(f.cycle_id, f.order_id, f.intent_id) IS NOT NULL)))
           AND NOT EXISTS (SELECT 1 FROM public.subscription_renewal_outcomes e
             WHERE e.renewal_operation_id = o.id AND (e.outcome <> 'refused'
               OR e.reason IS NULL OR e.reason NOT IN ('inventory_unavailable','reservation_expired')
               OR e.external_ref IS NOT NULL OR e.operation_fingerprint <> o.operation_fingerprint
               OR e.event_key NOT IN (o.identity_key||':inventory', o.identity_key||':reservation-expired')))) AS recoverable_wait
  FROM roots o
  LEFT JOIN public.subscription_stock_wait_cases w ON w.renewal_operation_id = o.id
  LEFT JOIN public.fulfillment_inventory_reservations a ON a.renewal_operation_id = o.id
), routes AS (
  SELECT o.id, reason
  FROM roots o JOIN stock s USING (id)
  CROSS JOIN LATERAL (VALUES
    ('first_charge', o.state = 'claimed' OR s.held_reservation),
    ('stock_wait', s.recoverable_wait OR (s.held_reservation AND s.stock_wait_state = 'stock_secured'))
  ) AS route(reason, chargeable)
  WHERE chargeable
  UNION ALL
  SELECT f.id, reason FROM financial f
  CROSS JOIN LATERAL (VALUES
    ('prepared_first_charge', f.state = 'attempt_prepared' AND f.unsettled AND f.payable),
    ('unpaid_intent', f.intent_id IS NOT NULL AND f.unsettled AND f.payable),
    ('provider_attempt', f.unresolved_provider_attempts IS NOT NULL OR (f.provider_open AND f.unsettled AND f.payable)),
    ('record_attempt', f.provider_open AND f.intent_state <> 'cancelled'),
    ('provider_state_open_after_cancellation', f.intent_state = 'cancelled' AND f.provider_open),
    ('sandbox_attempt', f.intent_channel = 'sandbox' AND f.payable
      AND f.intent_state <> 'settled'),
    ('sandbox_ack', f.channel = 'sandbox' AND f.state = 'attempt_prepared'
      AND (f.external_attempt_acknowledged_at IS NULL OR f.unsettled)),
    ('retry', f.retry_state IN ('waiting','prepared') AND f.cycle_state = 'payment_pending' AND f.unsettled),
    ('failure_handoff', f.failure_handoff <> 'recorded' AND f.cycle_state = 'payment_pending'
      AND f.unsettled AND f.payable)
  ) AS route(reason, chargeable)
  WHERE chargeable
), listed AS (
  SELECT id, array_agg(DISTINCT reason ORDER BY reason) AS reasons FROM routes GROUP BY id
)
SELECT o.id AS operation_id, o.subscription_id, o.scheduled_at, o.state AS operation_state,
       o.subscription_status, o.next_cycle_at, o.terminal_reason,
       o.cycle_snapshot->'totalAmountMinor' AS frozen_amount_minor, o.cycle_snapshot->>'currency' AS currency,
       CASE WHEN o.unknown_provenance AND l.reasons <> ARRAY['provider_state_open_after_cancellation']
         THEN l.reasons || ARRAY['unknown_provenance'] ELSE l.reasons END AS reasons,
       s.stock_wait_id,
       CASE WHEN s.recoverable_wait AND s.stock_wait_id IS NULL THEN 'uncaptured' ELSE s.stock_wait_state END AS stock_wait_state,
       s.reservation_id, s.reservation_state,
       (SELECT jsonb_agg(to_jsonb(f) - ARRAY['id','state','channel','intent_channel','payable','unsettled','provider_open',
           'attempt_prepared_at','external_attempt_acknowledged_at'] ORDER BY f.order_id)
        FROM financial f WHERE f.id = o.id AND COALESCE(f.cycle_id, f.order_id, f.intent_id) IS NOT NULL) AS payment_artifacts
FROM roots o JOIN listed l USING (id) JOIN stock s USING (id)
ORDER BY o.id;

-- Late arrivals whose persisted renewal schedule still needs alignment.
SELECT s.id AS subscription_id, c.id AS predecessor_cycle_id, c.order_id AS predecessor_order_id,
       leaf.shipment_id, s.next_cycle_at AS observed_due_at, leaf.latest_delivery_at, s.cadence_days,
       o.id AS occupying_operation_id, o.state AS occupying_operation_state,
       conflict.successor_cycle_id, 'late_arrival_alignment_pending' AS reason
FROM public.subscriptions s
JOIN public.subscription_renewal_terms t ON t.subscription_id = s.id AND t.delivery_admission = 'allowed'
JOIN public.subscription_delivery_alignment_cycles c ON c.subscription_id = s.id
  AND c.status = 'paid' AND c.cycle_number IS NOT NULL
LEFT JOIN public.subscription_renewal_operations predecessor ON predecessor.id = c.renewal_operation_id
LEFT JOIN public.subscription_renewal_operations o ON o.subscription_id = s.id AND o.scheduled_at = s.next_cycle_at
CROSS JOIN LATERAL (
  WITH ownership_subjects(subscription_id, client_id, contract_version, operation_id, cycle_id, order_id, check_current) AS (
    SELECT s.id, s.client_id, predecessor.cycle_snapshot->>'contractVersion',
           predecessor.id, c.id, c.order_id, true
    UNION ALL
    SELECT s.id, s.client_id, o.cycle_snapshot->>'contractVersion',
           o.id, booked_order.subscription_cycle_id, booked_order.id, false
    FROM (VALUES (o.id)) operation(id)
    LEFT JOIN public.subscription_cycles booked_cycle ON booked_cycle.renewal_operation_id = operation.id
    LEFT JOIN public.commerce_settlement_intents linked_intent ON linked_intent.renewal_operation_id = operation.id
    LEFT JOIN public.subscription_retry_obligations linked_retry ON linked_retry.renewal_operation_id = operation.id
    LEFT JOIN public.commerce_orders booked_order ON booked_order.renewal_operation_id = operation.id
      OR booked_order.subscription_cycle_id = booked_cycle.id
      OR booked_order.id IN (linked_intent.order_id, linked_retry.order_id)
  )
  SELECT
/* Paste the shared renewal ownership predicate here. */
) ownership(is_legacy)
CROSS JOIN LATERAL (
  SELECT (array_agg(p.id ORDER BY p.delivered_at DESC, p.id))[1] AS shipment_id,
         max(p.delivered_at) AS latest_delivery_at
  FROM public.fulfillment_shipments p
  WHERE p.order_id = c.order_id AND NOT EXISTS (
    SELECT 1 FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id = p.id)
  HAVING count(*) = count(p.delivered_at) AND max(p.delivered_at) > s.next_cycle_at
) leaf
CROSS JOIN LATERAL (
  SELECT (array_agg(x.id ORDER BY x.id) FILTER (WHERE x.renewal_operation_id = o.id
           AND x.scheduled_at = o.scheduled_at AND x.cycle_number > c.cycle_number
           AND x.status <> 'paid'))[1] AS successor_cycle_id,
         count(*) FILTER (WHERE (x.renewal_operation_id = o.id AND x.scheduled_at = o.scheduled_at
           AND x.cycle_number > c.cycle_number AND x.status <> 'paid') IS NOT TRUE) AS blockers
  FROM public.subscription_delivery_alignment_cycles x
  WHERE x.subscription_id = s.id AND (
    x.cycle_number > c.cycle_number OR (x.cycle_number IS NULL AND x.id <> c.id)
    OR (x.status = 'paid' AND x.cycle_number = c.cycle_number AND x.order_id IS DISTINCT FROM c.order_id))
) conflict
WHERE (SELECT mode FROM public.subscription_delivery_alignment_control WHERE singleton) = 'auto_align'
  AND s.status = 'active' AND s.next_cycle_at IS NOT NULL AND conflict.blockers = 0
  AND ownership.is_legacy
  AND NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases d
    WHERE d.subscription_id = s.id AND d.status IN ('open', 'expired'))
  AND NOT EXISTS (SELECT 1 FROM public.subscription_delivery_alignment_cases a
    WHERE (a.predecessor_order_id = c.order_id AND a.state <> 'shadow')
       OR (a.subscription_id = s.id AND a.state IN ('protected', 'manual_review')
           AND (a.predecessor_cycle_number IS NULL OR a.predecessor_cycle_number >= c.cycle_number)))
ORDER BY s.id;

COMMIT;
```

Retry attempt identifiers refer to the current prepare receipt. A remote-reference
flag records presence. Use the payment owner's readback or closure procedure to
resolve the attempt.

### Repair a pending delivery alignment

1. **Resolve occupants first.** Route a `claimed` or `reserved` operation without preparation through the subscription or inventory owner. Release or refuse it using the exact stored claim and valid token. If needed, use ordinary exact takeover solely for release authority after forward commit, with dispatch paused. Close recoverable stock waits and held reservations. Preserve the operation row, due instant, wire, fingerprint and history. The old `refused` row keeps occupying that instant and remains visible while the schedule gap persists.
2. **Use the payment owner for prepared or uncertain work.** Resolve the original attempt with verified truth or authorized closure, preserving identity and amount. A successor cycle, live financial work, open or recoverable stock, or uncertain disposition blocks the schedule write. If the artifact remains, use the lifecycle owner for safe disposition. Keep affected dispatch paused until it is resolved. Any authorized suspension or closure must remove the subscription from the resumed population, and reactivation requires owner verification of the appropriate due date.
3. **Revalidate under the subscription lock.** The installation owner begins `READ COMMITTED`, locks the subscription `FOR UPDATE`, then reruns the exact alignment statement, with the shared ownership predicate, for that subscription in the next statement. A v3 exclusion yields zero schedule or case writes, including when an earlier report identified the gap. Verify changed candidates afresh. Write only with no occupant or with a durably `refused` occupant, no prepared or acknowledged attempt, no open or recoverable stock and no linked cycle, order, intent or retry. Keep the lineage fence from revalidation through commit. Use the verified arrival route’s time zone and the incumbent calendar-day arithmetic. If eligibility or time-zone provenance is ambiguous, keep affected dispatch paused for owner review.
4. **Apply the clamp and case settlement together.** Use `subscription_delivery_alignment_upsert_case` with `auto_align`, `overdue_renewal`, the correlated predecessor and locked observed due. Prefer the selected leaf’s shadow case. For a replacement with no direct case, use the first order shadow by `created_at, id`, with its shipment ID if present and the selected leaf otherwise. Record the selected case’s verified timestamp with `LEAST(COALESCE(delivered_at, verified_at), verified_at)`. Set `next_cycle_at = GREATEST(next_cycle_at, latest_unsuperseded_delivery + make_interval(days => cadence_days))`, update its timestamp and settle the promoted and shadow cases as aligned with the returned due. Commit together. A rerun finds no gap and writes nothing. Preserve shipment facts, arrival receipts and the payment graph. Ordinary arrival replay leaves the timestamp intact, case resolution releases without shifting, and replacement confirmation computes from its own time.

Use the installation owner. Substitute the verified arrival writer's time zone and
the reported subscription ID below. Paste the full statement that returns
`late_arrival_alignment_pending`, including the shared ownership predicate, in place of the SQL comment, without its final
semicolon. Use a fresh transaction for each subscription.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL TIME ZONE '<arrival time zone>';

DO $repair$
DECLARE
  target_subscription constant uuid := '<subscription ID>';
  gap record;
  case_shipment uuid;
  repaired_due timestamptz;
BEGIN
  PERFORM id FROM public.subscriptions WHERE id = target_subscription FOR UPDATE;
  FOR gap IN
    SELECT pending.* FROM (
      /* Paste the expanded alignment statement here. */
    ) pending
    LEFT JOIN public.subscription_renewal_operations o ON o.id = pending.occupying_operation_id
    WHERE pending.subscription_id = target_subscription
      AND pending.successor_cycle_id IS NULL
      AND (o.id IS NULL OR (
        o.state = 'refused' AND o.attempt_prepared_at IS NULL AND o.external_attempt_acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.fulfillment_inventory_reservations a
          WHERE a.renewal_operation_id = o.id AND a.status = 'held')
        AND NOT EXISTS (SELECT 1 FROM public.subscription_stock_wait_cases w
          WHERE w.renewal_operation_id = o.id AND w.state IN ('waiting', 'stock_secured'))
        AND public.subscription_stock_wait_frozen(o.subscription_id, o.scheduled_at) IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM public.commerce_orders ord WHERE ord.renewal_operation_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM public.commerce_settlement_intents i WHERE i.renewal_operation_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM public.subscription_retry_obligations r WHERE r.renewal_operation_id = o.id)
      ))
  LOOP
    SELECT a.shipment_id INTO case_shipment
    FROM public.subscription_delivery_alignment_cases a
    JOIN public.fulfillment_shipments leaf ON leaf.id = gap.shipment_id
    WHERE a.predecessor_order_id = gap.predecessor_order_id AND a.state = 'shadow'
      AND (a.shipment_id = leaf.id OR leaf.replaces_shipment_id IS NOT NULL)
    ORDER BY (a.shipment_id IS NOT DISTINCT FROM leaf.id) DESC, a.created_at, a.id
    LIMIT 1;
    case_shipment := COALESCE(case_shipment, gap.shipment_id);
    PERFORM public.subscription_delivery_alignment_upsert_case(
      case_shipment, gap.predecessor_order_id, gap.subscription_id, gap.predecessor_cycle_id,
      (SELECT cycle_number FROM public.subscription_delivery_alignment_cycles
       WHERE id = gap.predecessor_cycle_id AND order_id = gap.predecessor_order_id),
      'auto_align', 'overdue_renewal', gap.observed_due_at);
    UPDATE public.subscription_delivery_alignment_cases
    SET delivered_at = LEAST(COALESCE(delivered_at, gap.latest_delivery_at), gap.latest_delivery_at),
        updated_at = now()
    WHERE shipment_id = case_shipment;
    UPDATE public.subscriptions
    SET next_cycle_at = GREATEST(next_cycle_at, gap.latest_delivery_at + make_interval(days => gap.cadence_days)),
        updated_at = now()
    WHERE id = gap.subscription_id
    RETURNING next_cycle_at INTO repaired_due;
    UPDATE public.subscription_delivery_alignment_cases
    SET state = 'aligned', aligned_next_cycle_at = repaired_due, aligned_at = now(), updated_at = now()
    WHERE predecessor_order_id = gap.predecessor_order_id AND state IN ('protected', 'shadow');
  END LOOP;
END;
$repair$;

COMMIT;
```

### Known issues and limitations

**Late arrivals and writer changes.** With automatic alignment enabled, an under-granted writer can record an arrival while leaving the old due time. Repairing grants leaves previously recorded dates as they were. Use the alignment check and qualify affected routes before changing them, including after dispatch resumes. The checks describe their database snapshot. If a late arrival commits after the final check for an already-claimed renewal that has no alignment case or only shadow cases, takeover can still use the old due date.

**Earlier schedule changes.** A prior pause, resume, or reschedule can change the due date used by the alignment check. If the due date changed after a late arrival, have the subscription owner review the original schedule and verified arrival before returning that subscription to billing.

**Cancelled renewals with open provider state.** Lifecycle cancellation can leave provider state open after closing the settlement intent. Automatic provider preparation refuses the cancelled intent. Do not call `recordAttempt` for these rows. Retain the operation ID for payment-owner follow-up. A row with only `provider_state_open_after_cancellation` allows dispatch to resume.

## Prepare the optional checkout owner

Ordinary upgrades on the four qualified profiles require no new login.
Connected-store restore keeps the target's verified grants and ledger.
Legacy has no checkout opt-in. A regular legacy upgrade uses a cluster
without the checkout login. If the login exists for another database,
the grant unit records a no-op, but legacy inventory can refuse the extra
cluster role. Use a qualified installation or a separate cluster.

| Qualified profile | Who provisions the login outside migration | Who preserves TEMP and applies the grant |
| --- | --- | --- |
| Bootstrap migrator | The bootstrap host | The bootstrap database and definition owner |
| Separate migrator | The bootstrap host | The separate database and definition owner |
| Restricted installer-managed | The bootstrap host | The restricted database and definition owner |
| Restricted operator-provisioned | The designated role operator under bootstrap control | The restricted database and definition owner |

For qualified-v2 operator-provisioned installations, the designated host
role operator provisions the login under bootstrap control. On PostgreSQL
16, ask the membership grantor to remove the creator edge. Have the
database owner preserve TEMP for the installation roles that use it
before revoking TEMP from PUBLIC. Coordinate role changes across all
affected databases.

Once an installed catalogue includes the approved grant unit and the
selected database has recorded it, run this operation with the same
installation binding and direct definition-owner connection as the
migration runner:

```ts
import {
  applyPlatformCheckoutOwnerGrant,
  type QualifiedAdminPostgresInstallation,
  type QualifiedPostgresInstallation,
} from "@openlup/platform/migrations";

export function prepareCheckoutOwner(
  connectionString: string,
  installation: QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation,
) {
  return applyPlatformCheckoutOwnerGrant({ connectionString }, installation);
}
```

The operation serializes with migration and restore on the selected database.
Keep host role, role-default, local DDL and ACL administration excluded until it
returns. Repeating it returns the same `{ state: "granted" }` and preserves the
ledger. Verify that result on the selected database before binding any
checkout credential to a supported host. For `checkout_owner_login_unready`,
ask the installation owner to prepare and verify the dedicated checkout
login. For `checkout_owner_acl_mismatch`, ask the installation owner to
verify the approved checkout access for this database. If connected-store
restore refuses target access, ask the installation owner to verify the
target installation.

## Inspect and apply

1. Call `status()` to inspect the applied and pending canonical paths. It
   validates the catalogue, ledger and selected session requirements.
2. Call `apply({ dryRun: true })` to list pending paths without applying SQL.
   Its returned `applied` array means proposed work in this mode.
3. Call `apply()` to execute the pending suffix in catalogue order. Each unit
   and its ledger insert commit in one transaction. A failed unit rolls back;
   earlier committed units remain recorded. Repeat with the same valid
   catalogue to resume from that prefix.
4. Confirm completion with `status()`. A completed chain has no pending paths;
   another `apply()` performs no migration SQL and rechecks the live inventory.

The `public.platform_schema_migrations` ledger records each canonical path,
SHA-256 digest, position and execution timestamp. The runner checks its table
shape before reading rows, then requires those rows to match the exact manifest
prefix. Do not repair a refusal by editing the ledger or the packaged SQL.

Refusals include these error messages:

| Message | Meaning |
| --- | --- |
| `platform migration catalog rejected:` | The catalogue or manifest failed validation; details follow the prefix. |
| `platform migration ledger relation is not safe to read` | The ledger's owner or database-object shape failed admission. |
| `platform migration ledger contains an extra row` | Installed history extends beyond the selected catalogue. |
| `platform migration ledger is not the exact manifest prefix at position` | A path, digest or position differs; the position follows the message. |
| `platform migration inventory rejected:` | The live object inventory differs from the manifest's pinned inventory; details follow the prefix. |

The live inventory is checked after apply, and on status or dry-run when the
whole selected chain is already installed. A pending dry-run does not certify
the final inventory. Inventory rejection can occur after migrations have
committed; it does not roll back the whole upgrade.

### Session and ledger admission

A trusted migration source may supply `assertSession` to observe host facts
once under the advisory lock, after exact ledger-prefix admission and before
status, dry-run or pending SQL. This callback neither provisions nor qualifies
a hosted installation.

Every source uses catalog-bound locks and admits only the canonical baseline
ledger catalog shape before reading its exact prefix. The fingerprint stays
exact except for numeric `pg_attver` column version markers in a nonempty,
one-dimensional array starting at index 1; every other attribute option refuses.
A pending unit locks an installed ledger before its first catalog read in that
transaction and preserves the connection's isolation setting.

## Back up and restore the database

A backup is useful only when the restored database passes the runner's final
check. That check compares owners and permissions too, so the login that
restores matters. Rehearse on a separate database before you need it. The new
server must run PostgreSQL 16, like the old one.

`pg_dump` does not record who owns an extension. The migration login must own
`pg_trgm`, so let that login create it before the restore. A PostgreSQL
superuser then restores everything else with its recorded owner.

1. Stop the store and its workers. Dump the database, and the roles if you move
   to another server. Role output contains password hashes, so keep it private.

   ```sh
   pg_dump -Fc -d "$SOURCE_SUPERUSER_URL" -f store.dump
   pg_dumpall --roles-only -d "$SOURCE_SUPERUSER_URL" > roles.sql
   ```

2. On another server, create the roles first with `roles.sql`. Leave out the
   lines for a superuser that already exists there.
3. Create an empty database owned by the migration login. Create the extension
   as the migration login, then restore as a superuser. In the commands below,
   `store` and `migration_login` are your names. `TARGET_SERVER_URL` is a
   superuser on an existing database, such as `postgres`. The other two URLs
   point at the new database.

   ```sh
   psql -d "$TARGET_SERVER_URL" -c 'CREATE DATABASE store OWNER migration_login'
   psql -d "$TARGET_MIGRATION_URL" -c 'CREATE EXTENSION pg_trgm WITH SCHEMA public'
   pg_restore --exit-on-error -d "$TARGET_SUPERUSER_URL" store.dump
   ```

4. Add what a plain dump leaves out: the database comment, database settings and
   database grants.

5. Run `status()`. It must report no pending paths, or only those of a newer
   package.
6. If the database belongs to a store made from the starter, hold its recurring
   jobs before you start the store. See
   [Hold the jobs of your own database](#hold-the-jobs-of-your-own-database).
7. Start the store and check a known order before you accept sales.

Use this table to choose the logins:

| Installation | Creates `pg_trgm` | Restores |
| --- | --- | --- |
| `legacy` | The login that ran the migrations | The same login, if it is a superuser |
| `qualified-v2` | `migrationLogin` | `migrationLogin`, which is a superuser, or another superuser |
| `qualified-admin` | `migrationLogin` | A superuser. `migrationLogin` cannot restore objects of other owners |

For the local starter, use its own commands below instead of these steps.

### Back up and restore the starter

Run both commands in the store's directory. They work only on the store that
`./lifecycle up` started there, and name it before they do anything.

A store from an earlier version gets the commands with the starter files upgrade.
Run its usual `./lifecycle up` once before you restore. If the store was created
with 1.3.0 or earlier, do that before the backup too.

```sh
./lifecycle backup
```

The shop keeps running. The command writes one new file in the store's directory,
reads it back and prints its path. It never replaces an earlier file. The file
holds the database and the catalogue builds, with the store name, configuration,
OpenLup version and time. **It contains customer data.** Only your user account
can read it. Copy it to a safe place outside this computer. Nothing is uploaded.

To restore a backup:

1. **First make a backup of the store as it is now.** It is your way back, and
   after the restore it is too late for it. The shop stops, so no order is missed.
   Do not run `./lifecycle down` before it, because the backup needs the shop's
   container:

   ```sh
   ./lifecycle backup --stop
   ```

   If this fails while the database still runs, you can still do step 2, but then
   there is no way back.
2. Restore the older file. The shop starts again with it:

   ```sh
   ./lifecycle restore <file>
   ```

The command loads the backup beside the current database and runs the installer
of `./lifecycle up` on it. Only then does it stop the shop, exchange the
databases and start the store with the backup's own configuration. If the
installer refuses the backup, the command prints the reason and leaves the store
as it was. If the shop does not run then, the message has the command to start
it. Restore only files that you made yourself.

The store starts with its recurring jobs on hold. The shop sells, but it charges
no renewal and sends no order mail until you
[release the jobs](#after-a-restore).

A restore takes the store back to the time of the backup. Later orders are no
longer in the shop. The previous database and its catalogue builds stay under a
dated name, such as `neutral_store_before_20270110_091500`. They take disk space,
and that database contains customer data. The starter has no command that removes it.

To go back, restore the backup from step 1 and follow
[After a restore](#after-a-restore). The newest previous database is then the older
store that you just left. Its list also shows the pauses, cancellations and dates
from the older file, so first settle there which state is right.

**Do not put a previous database in use by hand.** The restored store can have
charged the same renewals, and the catalogue builds must move with the database.
The restore holds the recurring jobs of the previous database too, and says so if
it could not. After several restores, the orders from before the first one are in
the database with the oldest name.

**If the database does not start**, it is often only a stale lock, for example after
a power cut, and then nothing is lost. Run `./lifecycle up` and follow the reason
that it prints. For `starter_runtime_database_lock_held`,
[recover the lock](../how-to/build/customize-the-starter.md#recover-a-stale-database-lock)
and keep this store. If it names no reason, read the last lines of
`docker logs <store>-database-1`, and free the disk if it is full.

Only if the data itself is damaged, move the store into a second directory, on the
same server if you like. Keep your backup file:

1. Run `./lifecycle down`. It keeps the damaged data. Never start this store again.
2. Follow steps 2 to 4 below, with another `COMPOSE_PROJECT_NAME`.
3. Do every step of [After a restore](#after-a-restore). The new store has no
   previous database, so no list shows who cancelled or paused after the backup.
   Treat the subscriptions as for a previous database that cannot be read, in
   [Release held recurring jobs](../how-to/operate/background-jobs.md#release-held-recurring-jobs).

To move a store to another server, first look at `./lifecycle jobs`. If the jobs are
held, finish [After a restore](#after-a-restore) here before you move. The previous
databases do not move with the file, so the new server cannot compare with them.

1. Run `./lifecycle backup --stop`. The shop stops, so no later order is missed.
2. Copy the store directory without `.context` to the new server. Copy the
   backup file too, but keep it outside the store directory.
3. There, run `npm ci`, then `./lifecycle restore <file>`. If you use another
   `COMPOSE_PROJECT_NAME`, write it into `.env` in the new directory, unset it in
   your shell, and add `--from <store>` with the old name. Otherwise a later
   command can start the old store. Set `OPENLUP_STARTER_PORT` for a port other
   than 4319. The restore prints the port that it uses. If this first restore stops
   early, begin again at step 2 with another directory and another name. Your
   backup file is still complete.
4. Send your domain and your payment provider's events to the new server.
5. Never start the old store again. Only if you made the file in step 1 just now,
   the store stayed stopped since then, and its jobs were not held: do steps 1 and 3
   of [After a restore](#after-a-restore), then release the jobs. Only a customer who
   was already on the provider's page can have paid after such a backup. Otherwise,
   for example because the old server is gone, do every step. Count from `backupAt`
   in `./lifecycle jobs`, and treat the subscriptions as for a previous database that
   cannot be read, in
   [Release held recurring jobs](../how-to/operate/background-jobs.md#release-held-recurring-jobs).

The restore refuses a backup of another store unless `--from` names it. Even then,
a demo cannot replace a [store from a brief](../start/store-from-a-brief.md), or the
other way round. It also
refuses a backup from a newer OpenLup version. The commands do not support your
own external database. Follow the general steps above for that.

### After a restore

A restored store does not know what happened after its backup. Do these steps in
this order before you release its recurring jobs.

On the same server, the old store is the previous database. To look something up
there, open it with your store's name and the dated name from
`./lifecycle jobs`:

```sh
docker compose --project-name <store> exec database psql -U starter_install -d neutral_store_before_20270110_091500
```

1. **Send no parcel before you have compared the orders.** List every order that you
   shipped, refunded or cancelled since the time of the backup. Use the old store,
   your carrier and your payment provider. In this store such an order can look paid
   and ready to send. Do not send or refund it again, and give the list to everyone
   who packs. When an order that you shipped is paid here,
   [record its parcel](../how-to/build/customize-the-starter.md#require-automatic-delivery-alignment-for-new-purchases)
   again, because the next renewal can wait for it.
2. **Stop the original store for good**, if it still runs somewhere else.
   Otherwise both stores charge the same customers.
3. **Find every payment since the backup.** Open your payment provider's page and
   list the successful payments since the time of the backup. Look for each order
   in the panel. With the reference card adapter, the `orderRef` in the payment's
   metadata names it. With another adapter, use the customer, amount and time.
   Also look up every order under `openOrdersAtBackup` in `./lifecycle jobs` by its
   payment reference, because the provider can date its payment before the backup.

   | In this store | What to do |
   | --- | --- |
   | The order is here and unpaid | Send the provider's payment event again, then look at the order. If it is paid, send it only if it is not on your list from step 1. If it expired or was cancelled, refund the payment or make a new order for the customer, unless it is on that list. |
   | The order is here and paid | Send it only if it is not on your list from step 1. |
   | The order is not here, and the payment was a purchase | The store answers its event with `503` and cannot create the order. If the order is not on your list from step 1, ship it from the old order, or refund it. The customer must order a first subscription again. |
   | The order is not here, and the payment was a renewal | Correct the subscription in step 4. |

4. **Correct the subscriptions.** Follow
   [Release held recurring jobs](../how-to/operate/background-jobs.md#release-held-recurring-jobs)
   up to its last step. It explains `./lifecycle jobs`, which lists the
   cancellations, pauses, dates, renewals and erasures that a previous database knows.

   **After several restores, or after you went back to a newer backup, first settle
   which state of a customer is right.** It is the state in the store that you used
   before the first of these restores. A customer who is not listed under a database
   has the same state there as here, but only if that database could be read. One that
   is shown as `unreadable` tells you nothing about any customer. Add what the
   customer asked for or paid later in another store, but not your own corrections
   there. `lastEventAt` is the time of the last change in each previous database. If
   this store differs from the right state, follow the table for the database that has
   it. If this store is right, look at the entry for the customer:

   - Nothing under `stopsRelease`: change nothing.
   - Active here: follow the row “that is the older state”.
   - Paused here with an end: note `resumesAt` and `nextDateAfterPause` under `here`
     first. Then follow the row “Paused, with or without an end” with these two times.

   If a customer does not fit, pause this customer without an end and decide by hand.
5. **Repeat what no list shows.** Look in the old store or in your mailbox for new
   addresses, cards, withdrawn consents and revoked operators, and for erased customers
   if `./lifecycle jobs` shows no previous database. Look also for changed
   products, quantities and delivery intervals of subscriptions: the next renewal
   would use the old ones. The table `subscription_events` in the old database has
   these changes with their times.
6. **Correct the stock** for all payments since the backup. An event that you send
   again takes stock without asking whether it is free.
7. **Release the jobs** with the last step of the page from step 4.

Some things can still reach a customer twice:

- A parcel, if somebody packed an order before you compared it in step 1.
- A customer whose order was open at the backup can place and pay a new one before
  you send the event again.
- The panel offers a refund again that you made after the backup. Check the
  provider first.
- Order mail, the mail about an expired checkout or about a parcel that you record
  again, and one renewal notice can go out a second time.
- A renewal that was due before the release is charged at the release. If its date
  has passed, the customer gets no new notice.
- A tax posting that is repeated can end as `tax_reference_conflict`.

### Hold the jobs of your own database

`./lifecycle restore` sets the hold by itself. If you restored an external
database with your own tools, apply the pending migrations first. Then set the hold
with this statement before any process of the store starts. Replace the first time with the time of your backup, in UTC:

```sql
WITH paused AS (
  SELECT coalesce(jsonb_object_agg(job_name, paused_until), '{}') AS jobs
    FROM public.platform_job_controls
   WHERE job_name NOT IN ('promotion-claim-sweep', 'platform-watchdog')
), held AS (
  INSERT INTO public.commerce_settings (key, value_text)
  SELECT 'starter_jobs_hold', jsonb_build_object('backupAt', '2027-01-10T09:15:00Z',
      'heldAt', (to_jsonb(date_trunc('second', now() AT TIME ZONE 'UTC')) #>> '{}') || 'Z',
      'reason', 'restored', 'paused', jobs)::text
    FROM paused
  ON CONFLICT (key) DO NOTHING
)
UPDATE public.platform_job_controls SET paused_until = '9999-12-30T23:59:58.417233Z'
 WHERE job_name NOT IN ('promotion-claim-sweep', 'platform-watchdog');
```

Run it only once, as the login that owns the tables. Then follow
[After a restore](#after-a-restore). `./lifecycle jobs` works only on the bundled
database, so compare the subscriptions with your old database yourself. When every
step is done, release the jobs with this statement. It gives back earlier pauses, but it
does not discard reminders that are already due:

```sql
WITH released AS (
  DELETE FROM public.commerce_settings WHERE key = 'starter_jobs_hold'
  RETURNING value_text::jsonb -> 'paused' AS paused
)
UPDATE public.platform_job_controls SET paused_until = (released.paused ->> job_name)::timestamptz
  FROM released WHERE paused_until = '9999-12-30T23:59:58.417233Z';
```

### Restore with 1.17.1 or earlier

With 1.17.1 or earlier, `status()`, `apply()` and `./lifecycle up` refuse
every restored database with `object inventory SHA-256 mismatch`. The data and
the rights are correct. PostgreSQL stores some default owner grants, `pg_dump`
leaves them out, and the check treated that as a change. Update the packages,
then run the check again. No SQL is needed.

If you cannot update yet and use `qualified-v2` or `qualified-admin`, run this
SQL in the restored database as a superuser. It stores each owner's default
grant again and gives nobody a new right. Run it after every restore. It also
repairs an upgrade that has stopped with this message. In the starter,
`starter_install` on `neutral_store` runs it, before you repeat `./lifecycle up`.
For `legacy`, update the packages.

```sql
DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind,
           c.oid::pg_catalog.regclass::text AS name, c.relowner::pg_catalog.regrole AS owner
      FROM pg_catalog.pg_class c
     WHERE c.relnamespace IN ('public'::pg_catalog.regnamespace,
         'acquisition_private'::pg_catalog.regnamespace)
       AND c.relkind IN ('r', 'p', 'v', 'S') AND c.relacl IS NULL
       AND c.relname NOT IN ('commerce_return_receipts',
         'customer_delivery_preferences', 'customer_payment_preferences')
    UNION ALL
    SELECT 'SCHEMA', n.oid::pg_catalog.regnamespace::text, n.nspowner::pg_catalog.regrole
      FROM pg_catalog.pg_namespace n
     WHERE n.nspname = 'acquisition_private' AND n.nspacl IS NULL
  LOOP
    EXECUTE pg_catalog.format('GRANT ALL ON %s %s TO %s', item.kind, item.name, item.owner);
  END LOOP;
END $$;
```

If the check still refuses the database, an object, owner or permission really
differs. Compare it with the source instead of changing the ledger or the check.

## Find the current function definition

Open the installed package's `sql/manifest.json` for the runner's generation.
Follow its baseline and ordered forwards, stopping at the applied prefix from
`status()` for a database with pending forwards. Resolve definitions from that
history before relying on module lists or filenames.

Find anchored `CREATE FUNCTION` or `CREATE OR REPLACE FUNCTION` declarations.
Read the full signature and body, then follow replacements and
`DROP FUNCTION` for the same signature in order. Resolve each overload
separately against the installed version. Treat calls, grants and release notes
as references.

For native `subscription_auto_resume_due(integer,timestamptz)`, the forward
`20261114110000_payment_method_refs.sql` replaces earlier auto-resume definitions.
Its assignment takes the later of the stored next cycle plus the actual pause
duration and execution time. It never brings the next cycle earlier. Follow
[timed pauses](../concepts/subscriptions.md#timed-pauses)
for eligibility and effects; a textual search for a clamp is not an invariant
proof.

## Check application compatibility

A compatible change lets the application continue reading and writing its
existing data contracts. Adding nullable storage or accepting additional status
values can preserve old rows, but the application still needs to understand any
new values or events it will consume. Install required schema additions before
deploying code that depends on them, and update producers and dispatchers
together before enabling newly introduced event flows.

Within 1.x, schema changes are additive: expand and backfill while preserving
contracts used by running and rollback applications. Contraction, including
removing or renaming an old shape, requires a major release. A privilege
reduction that closes a security weakness follows the
[security-hardening exception](../reference/stability.md#security-hardening).
An incompatible change must establish its expand, compatible deployment,
backfill and contract sequence before use. Catalogue acceptance proves identities and
the selected object inventory, not old/new application compatibility, data
backfill completion or a safe rollback. Reverting application files does not
undo committed SQL or durable effects.

Verify the selected chain and application combination, including replay and refusal
behavior. [Application file upgrades](./application-files.md) are a separate
operation and execute no database work.

For the native starter, apply `20261124200000_checkout_attempt_ledger` before
updating application files or starting the updated host. Older hosts can run
against the additive schema. The updated host begins counting in PostgreSQL
without importing old in-process counts.

| Startup diagnostic | Action |
| --- | --- |
| `starter_checkout_attempt_ledger_missing` | Apply the checkout attempt database forward and restart the starter. |
| `starter_checkout_attempt_ledger_execute_required` | Restore the checkout attempt routine's EXECUTE grant for the runtime role and restart the starter. |
| `starter_checkout_attempt_ledger_check_failed` | Check database connectivity and runtime credentials, then restart the starter. |

The post-publication released-pair qualification
uses both exact installed applications retained by the adjacent-set starter
proof. Their shipped runners use the starter bootstrap's `qualified-v2`,
installer-managed profile on PostgreSQL 16, with distinct install, runtime and
restore roles. They install the predecessor's packaged catalogue and apply the
target's packaged forwards. It kills a forward inside
its transaction, asserts `OPENLUP_E_SCHEMA_BEHIND/version_mismatch` using the
installed readiness evaluator with a supplied target catalogue-tail requirement,
then resumes and checks no-op replay. Target, predecessor and target code run
reads, fresh writes and replay against the unchanged upgraded schema. Named
`subscription_monotonic_clamp` assertions check late-arrival extension, no
earlier cycle and no stacked delivery or cycle across forward, code rollback
and replay. See the retained receipt for the actual pair and execution result;
an identical-catalogue pair records the interruption as
`not-applicable: no forward migrations in this pair` and still runs all
cross-version rollback and subscription checks.

The existing 0.23-prefix invoicing backfill proof remains **historical** and
separate. Contraction and adjacent-pair backfill remain **PARTIAL** until a real
retirement ships, because the 0.41→0.42 pair has no object needed only by the
older application. This proof adds no destructive migration, down-migration or
new admission grammar. Code rollback is proved only for the qualified adjacent
pair, selected PostgreSQL profile and retained reads, fresh writes, replay and
subscription assertions on the unchanged upgraded schema. It does not undo SQL
or durable effects, prove adjacent-pair backfill or contraction, or establish a
general rollback guarantee.

### Handle refusals from native destination SQL

Before applying the destination refusal forward, update callers of
`commerce_snapshot_destination_v2` and `commerce_read_destination_v2`.
The routines return expected refusals as a JSON result with
`outcome: "refused"`. Check that discriminator before reading success fields.
Use `code` and `field` to handle the case, and `fix` and `recheck` to guide
the next action. When your application owns a snapshot transaction, roll it
back before returning the refusal to the caller.

Handle `{ "evidenceDisposition": "erased" }` separately on an authorized
snapshot replay. Direct receipt routines still raise their existing SQL errors.
Unexpected database failures still raise an error.
