---
kind: feature
audience: npm
---
A buyer can ask for help with one upcoming subscription shipment, for example
to move its date. Staff can suggest a date. Only the buyer's own confirmation
moves the renewal. A request alone changes no order or subscription.

Migration: Apply `20261219231814_customer_shipment_requests.sql` before the
updated host, because the starter's support request list reads the new function.
The migration adds `public.customer_shipment_requests()` for `service_role`.
It changes no table and no existing request.
