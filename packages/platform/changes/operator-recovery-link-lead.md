---
kind: fix
audience: npm
---
An operator can now send a payment link for a declined renewal to a buyer who
never signed in. Before, `customer_support_issue_recovery` refused every client
with the stage `lead`. It now accepts such a client only for the client's own
open case, active subscription and unpaid renewal order.

Migration: Apply `20261219231831_operator_recovery_link_lead.sql`. It replaces one
function and changes no stored row.
