The US test-card checkout can sell subscriptions on separate schedules
in one order. The first delivery is shared. Each subscription then renews
on its own with the original card, its own address and tax calculation.

Migration: Apply `20261207140029_checkout_group_obligations.sql` before
updating the starter and renewal worker. Follow “Separate renewal intervals”
in the checkout guide. Existing single schedules keep their current method.
Set `offer.independentRenewals` to `false` to stop new grouped purchases.
Keep the migration and original account for servicing existing payments.
Revoking a shared card stops charges on every linked subscription.
