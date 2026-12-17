---
kind: feature
audience: npm
---
The PostgreSQL reconciliation reader can match cumulative and incremental
refunds against complete statements, distinguish confirmed zero from missing
coverage, and report disputes and refund allocations separately.
The card adapter now retains signed mode and account scope for new disputes.
Existing events without scope are not backfilled.

Migration: Existing settlement reads are unchanged. To opt in, grant the
dedicated reporting role read access to payment provider transitions and
order refund requests. Configure a trusted statement source for exact totals.
See the orders guide. No schema change is required.
