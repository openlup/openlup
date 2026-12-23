---
kind: fix
audience: npm
---
A paid one-time order with a discount code no longer blocks price changes for
24 hours in a store without purchase selection version 2. The order needs
tax-inclusive prices and complete, matching payment records. Payment can come
from the sandbox, or from a qualified provider test account in one attempt with
a signed event. Live provider payments and refunded orders with a code still
block a price until they are more than 24 hours old.

Migration: Apply `20261219231823_promotion_review_guard.sql` together with the
updated checkout host. It replaces one check function and changes no order,
price or table. The host now records the reviewed code on each new order. Orders
with a code that were created before the host upgrade lack this record. They can
block a price until they are more than 24 hours old. Do not edit order history.
