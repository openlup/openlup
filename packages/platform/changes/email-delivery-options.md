---
kind: feature
audience: npm
---

- The email adapter accepts custom message headers, including `List-Unsubscribe` and `List-Unsubscribe-Post`. Invalid or reserved headers fail before sending. Set `includeBlockedReason` to expose the validated block code on the outcome. A policy drop remains a terminal skip.
- Webhooks accept a per-request `createPort` instead of a fixed port. Optional `recordAttempt` records ignored signed events without opening a send port. Audit failures leave the acknowledgement unchanged.
