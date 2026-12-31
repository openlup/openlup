- Browser clients can read the payment intent, payment attempt, customer payment failure, subscription lifecycle, stored subscription, subscription cycle and customer fulfillment status lists from `@openlup/core/commerce-status`. The lists do not determine which transitions are allowed.

Migration: The existing payment, subscription and fulfillment exports keep working. Upgrade Core and Platform together before using the smaller entry. The accepted values and payment retry rules stay the same.
