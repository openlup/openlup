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
External payment adapters remain unsupported for mixed selections.
