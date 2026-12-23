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
application clock in the host answer. Do not compare them with the start or end of the offer.

The cart and the checkout now give an offer its own lifetime on the buyer's device,
also when the clock of that device is wrong. Before, a clock that was ahead made a
fresh offer unusable, and a clock that was behind showed an ended offer as valid.
A slow answer does not make an offer live longer. Tax-exclusive offers with a time
limit now also return `observedAt`, the database time that judges their end.

Accept the managed host, `shared` and client files together. A client that uses the
starter's `shared/transport.ts` gets `validUntil` already converted and must not convert
it again. If your client sends its own requests, follow the `observedAt` rule in
"Quote prices". No installed policy change is required.
A quote now fails when PostgreSQL cannot return its time. Subscription changes
saved while the clocks differed keep their stored price. Review them if a
planned price or discount changed during that time.
