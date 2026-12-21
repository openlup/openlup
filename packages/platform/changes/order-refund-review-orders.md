---
kind: feature
audience: npm
---
`public.payment_order_refund_review_orders()` returns the `order_id` of each
order whose `payment_order_refund_balance` status is `payment_review`. It
computes the balance only for orders with a refund, dispute or held-group
fact, instead of for every order. Like the balance read, it runs as a
security-definer function and only `service_role` may execute it. The
starter's support exception queue now reads refund review through it, with
the same rows and order.

Migration: Native installations apply
`20261219231806_order_refund_review_orders.sql`. It only adds the function.
