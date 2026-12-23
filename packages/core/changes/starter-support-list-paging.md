---
kind: fix
audience: npm
---
The operator's **Exceptions** list opens and pages when case ownership cannot
be read, for example because the assignment migration is missing or the duty
lead is no longer an active administrator. Every case then shows **Ownership
unknown**, and cases sort by their source target. **Overdue only** needs readable
ownership and returns `support_queue_unavailable` until it is restored.

Migration: No action is required. An integration that pages
`operator.exceptionsList` must pass the returned `next` back unchanged as
`after`, because it can now contain `order`.
