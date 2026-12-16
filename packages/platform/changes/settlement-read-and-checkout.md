---
kind: feature
audience: npm
---
Use `createPostgresCommerceSettlementReadPort` from
`@openlup/platform/commerce/server/postgres` on a dedicated reporting connection
to reconcile up to 100 orders with payment evidence. See Orders for coverage
and account selection. Unknown refund amounts remain explicit.

Tax adapters retain coverage for free shipping while omitting zero-basis shipping
tax positions. Native checkout can require a verified absence of an acquisition
campaign when the trusted host has disabled the initial offer.

Migration: Apply `20261207140021_tax_calculation_posting.sql` before deploying
the updated starter. This adds a service-only read for recovering tax posting
references on replay. Existing calculations and orders stay unchanged.
