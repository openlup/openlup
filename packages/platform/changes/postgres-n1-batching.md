---
kind: fix
---

- Batch PostgreSQL queries in communications delivery reconciliation (`listEvidence`), communications sync (`claimBatch`), invoicing delivery claiming (`claimDeliveries`), subscription at-risk notice control checks (`runAtRiskNotices`), and ecommerce event projection (`project`) to eliminate per-row N+1 round-trips without changing query semantics or public contracts.
