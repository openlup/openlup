---
kind: fix
audience: npm
---
The starter quotes prices, boxes, discounts and subscription changes at the
database time. When the application clock differed from PostgreSQL, a newly
priced product could not be bought. An ended or not yet started automatic
discount could be charged. A subscription change could keep a price that was
not in effect.

The tax date of a new quote is the earlier of the database and application
times, so tax can be posted after payment when the application clock is behind.
`observedAt` and `validUntil` of an introductory offer still follow the
application clock. Do not compare them with the start or end of the offer.

Accept the managed host files together. No installed policy change is required.
A quote now fails when PostgreSQL cannot return its time. Subscription changes
saved while the clocks differed keep their stored price. Review them if a
planned price or discount changed during that time.
