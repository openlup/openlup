---
kind: feature
audience: npm
---
`createPostgresPromotionSchedule` from `@openlup/platform/promotions` lets an
administrator schedule or withdraw two kinds of promotion:

- The installed first-subscription offer. It must be the only first-subscription
  offer in the store, and active when you first schedule it. You can schedule it
  again after a withdrawal. The older paired offers are not supported.
- A discount code created by the scheduler. It takes a whole percentage from 1
  to 99 off a whole one-time order, needs a total use limit and cannot be
  combined with another promotion. Its text and region cannot change later.

A code that already exists in the database cannot be taken over. Scheduling it
is refused with `promotion_schedule_unsupported`. A new scheduled code with the
same text is refused with `promotion_schedule_duplicate_code`.

- `preview(input, priceDigest)` returns the definition and a `reviewKey`.
- `apply(input, priceDigest, reviewKey)` saves the reviewed change.
- `replay(input, reviewKey)` returns the saved result, or `null` if there is
  none. Call it first when the reply to `apply` was lost.

Run all three in a transaction authenticated as a human administrator. The
service role cannot schedule promotions. If `apply` refuses with
`promotion_schedule_stale`, preview the change again.

Outside the approved dates, new buyers pay the ordinary price. A custom
`AcquisitionFinancialPolicy` can opt into this with `isManagedWindow(row)`.
Return `true` only for the exact approved definition. Without this method your
policy behaves as before.

Migration: Apply `20261219231815_promotion_schedule.sql`, then
`20261219231816_acquisition_window.sql`, before the updated package. The updated
checkout calls these functions even if you never schedule a promotion. The first
migration adds a receipt table and functions. The second lets price checks treat
a scheduled first-subscription offer outside its dates as inactive instead of
failing. Existing promotions stay unchanged until you schedule them. Codes that
you created without the scheduler keep their current management.
