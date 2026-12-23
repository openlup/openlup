---
kind: feature
audience: npm
---
`createPostgresPromotionSchedule` from `@openlup/platform/promotions` lets an
administrator schedule or withdraw one of two promotions: the standalone
first-subscription offer, or one code for a whole one-time order. A code takes
a whole percentage from 1 to 99 and a total use limit. It cannot be combined
with another promotion, and it keeps the same code and region when rescheduled.

- `preview(input, priceDigest)` returns the definition and a `reviewKey`.
- `apply(input, priceDigest, reviewKey)` saves the reviewed change.
- `replay(input, reviewKey)` returns the saved result, or `null` if there is
  none. Call it first when the reply to `apply` was lost.

Run all three in a transaction authenticated as a human administrator. The
service role cannot schedule promotions. If `apply` refuses with
`promotion_schedule_stale`, preview the change again.

Outside the approved dates, new buyers pay the ordinary price. A custom
`AcquisitionFinancialPolicy` can opt into this with `isManagedWindow(row)`.
Return `true` only for the exact approved definition. Without this method
your policy behaves as before.

Migration: Apply `20261219231815_promotion_schedule.sql`, then
`20261219231816_acquisition_window.sql`, before the updated package. The updated
checkout calls these functions even if you never schedule a promotion. The first
migration adds a receipt table and functions. The second lets price checks treat
a scheduled first-subscription offer outside its dates as inactive instead of
failing. Existing promotions stay unchanged until you schedule them.
