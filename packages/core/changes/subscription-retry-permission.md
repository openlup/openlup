---
kind: fix
audience: npm
---
Pass a verified failure class to `nextRetryAttemptAt` and `shouldScheduleRetry`.
Only `soft_retryable` and `soft_retry_delayed` schedule an automatic charge.
Reconcile an uncertain outcome first. For a confirmed refusal, use
`failureClassDecision` to check customer action and method replacement.
A generic suggestion to retry cannot override a specific restriction.
