---
kind: fix
audience: npm
---
Native checkout now refuses a quote when its promotion no longer matches what
was approved. Request a fresh quote and ask the buyer to review it again.

- `acquisition_terms_not_effective`: the quote contains the scheduled
  first-subscription discount, but the offer was withdrawn or its dates ended
  after the quote. A fresh quote uses the ordinary price. The same code appears
  for new subscribers when the scheduled offer was edited outside the scheduler.
- `acquisition_terms_changed`: a scheduled promotion changed, or the dates of a
  discount code ended, after the quote, or the promotion behind a one-time
  discount is missing or inactive. This also covers inactive promotions that
  were never scheduled. A scheduled code is refused when the buyer did not enter
  it, when the order uses tax-exclusive prices, or when its definition was
  edited outside the scheduler. The starter shows
  `starter_quote_refresh_required`.

Active codes that were never scheduled keep working in checkout, and completed
checkouts still return their original result.

If a fresh quote is refused again, a scheduled promotion was probably edited in
the database. Another quote does not help, and the scheduler refuses to
reschedule or withdraw it with `promotion_schedule_unsupported`. Ask the
database owner to restore the last approved definition, revision and active
state. They are in the `response` of the newest row for that promotion in
`public.commerce_promotion_schedule_receipts`.

Migration: Once a promotion is scheduled, change it only through the promotion
schedule API or the starter's **Promotions** panel. Do not edit its database
row. Custom checkouts should handle both codes by requesting a new quote.
