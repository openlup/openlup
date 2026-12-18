The native starter can exercise a mixed USD net-price checkout with one
renewal interval on its offline card fixture. Account order details now
add destination tax to the agreed net amounts once. The existing account
reader signature and response shape are unchanged.

Migration: Apply `20261207140026_checkout_us_mixed.sql` before updating the
native checkout host. Previously a tax-exclusive cart used one mode per
order. Keep those carts unchanged. For the controlled mixed exercise, pass
`lineKey` and `mode` together on each invocation line and keep their order
through tax calculation. Update the worker and host together before accepting
the first mixed order. Keep the original offline adapter, tax bridge and
receipts available for renewal and repair even after disabling new sales.
For mixed US orders using `@openlup/platform/payments/stripe` in test mode,
also apply
`20261207140027_checkout_payment_scope.sql`. Update the host and renewal
worker together. Set the adapter's own account reference to the test account
in the store's USD payment limits. Keep that account available for recovery.
The operator can reconcile signed initial-order refunds against paid positions
with a tax adapter that supports line reversals and recovery. Live sales and
store-initiated provider refunds remain outside this flow.
