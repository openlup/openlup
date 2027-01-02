- The starter worker and `./lifecycle renewal` can now use an optional
  `providerBindings.saleOwner` for eligible US test renewals. Previously
  only direct callers could supply this policy. Retries stay manual by default.

  Migration: Stop competing renewal jobs. Apply the matching starter upgrade.
  Replace pristine `host/store-operations.ts` and `host/scheduled-renewal.ts`
  together. Reconcile local changes before applying either replacement.
  Keep a missing or pristine `owned/host-mount.ts` as it is. Preserve customized
  mounts and check for an existing `saleOwner` property before restarting.
  Keep `renewal.usSaleRetry` absent or false unless every prerequisite under
  “Check a declined US renewal” in the limits guide holds. No new database
  policy is installed. Explicit modes still refuse mounted payment adapters
  with `payment_test_key_required`. Keep the simulator in those modes.
  Run `./lifecycle settings check --configuration <id>` before restarting
  one scheduler. Verify reporting reservations and tax posting independently.
