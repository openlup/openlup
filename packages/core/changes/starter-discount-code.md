---
kind: feature
audience: npm
---
Buyers can enter one discount code at the starter checkout. The field appears
for one-time carts without boxes in stores with tax-inclusive prices. A code
that does not apply is refused with `starter_promotion_codes_unsupported`.

A code works here if it was created under **Promotions**, or if it already
exists in the database in exactly this form: uppercase text used by one active
promotion, a whole percentage from 1 to 99 off the whole one-time order, no
combination with other promotions, no eligibility rules, a total use limit, no
limit per customer and `promotion-engine.v1`. Other existing codes are refused.

A paid order with a discount code does not block price changes if it was paid
through the sandbox and not refunded. Without purchase selection version 2, one
successful payment through a qualified provider test account also passes. It
must be the only payment attempt for the order. Other orders with a code, such
as live payments and refunds, can block price changes for 24 hours.

The checkout can also show what the same items cost as a one-time purchase.

Migration: The managed upgrade preserves `owned/client/src/checkout.tsx`. Your
current copy keeps working, but it shows no discount code field. If the file
matches the starter version you installed, replace it with
`templates/owned-client/unit/src/checkout.tsx` from the upgraded starter. In a
customized copy, merge these parts:

1. Import `supportsDiscountCode` from `@starter/shared/cart-draft`.
2. Return `promoCode: value('promoCode')` from `readBuyer`.
3. Add the `promoCode` input, shown when `supportsDiscountCode(cart, config)`
   is true, as in the template.
4. Add the message for `starter_promotion_codes_unsupported`.
5. Optionally show `quote.oneTimeSubtotalMinor`.

Rebuild the client. Test a one-time order with a valid code, with an invalid
code and without a code. No setting or database policy change is required.
