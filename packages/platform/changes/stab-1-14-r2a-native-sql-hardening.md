---
kind: fix
audience: npm
---
Harden native commerce, delivery-alignment, and job-ledger SQL routines:

- Fix `subscription_write_purchase_group` so bundle rows set `is_addon = false`
  and non-bundle rows aggregate `bool_or((p->>'isAddon')::boolean)` instead of
  failing with `21000` on Hamilton price-split SKUs.
- Update `catalog_bound_obligations_v2` to validate single-attachment editable
  virtual bundle templates against `subscription_renewal_term_lines` without
  falsely marking them `'unknown'`.
- Add partial index `idx_platform_job_runs_prune_keep` and precompute per-job
  latest `success`/`failed` run protection once in `platform_job_runs_prune`.
- Guard `subscription_purchase_group_links` calls in
  `subscription_delivery_alignment_open_exception_case` and
  `subscription_delivery_alignment_on_delivery` with `has_function_privilege`.
- Fall back to quantity/equal shipping weights on 0-minor items in
  `payment_order_refund_positions` and coalesce `jsonb_agg` so `positions` is
  never `NULL`.
- Lock `subscriptions` before `commerce_orders` and guard bundle
  `subscription_lines` insertion in `subscription_complete_renewal_attachment`.
- Handle active and released `fulfillment_exception` holds in
  `subscription_delivery_alignment_on_group_activation` while preserving the
  monotonic cycle clamp.
- Enforce `read committed` isolation and cap `lock_timeout` at `50ms` in
  `subscription_edit_bundle_template`.
- Read active row count and identity fields in a single statement in
  `platform_runtime_identity_matches`.

Migration: Apply `20261207140019_stab_1_14_commerce_and_job_ledger_hardening.sql`
after `20261207140017_job_ledger_v4_controls_receipts.sql`.
