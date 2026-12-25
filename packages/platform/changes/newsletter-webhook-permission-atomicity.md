---
kind: fix
audience: npm
---
### Harden newsletter webhook permission processing and event-time ordering

- Process newsletter provider webhook events atomically inside `communication_process_newsletter_webhook_event` so failed or incomplete deliveries do not stall behind idempotent receipt replay.
- Enforce event-time chronology (`occurredAt` bounded to `now()`), equal-timestamp suppression precedence, advisory locking on permission updates, non-revivability of existing suppressions from provider subscribe webhooks, and outbox pre-dispatch checks (`communication_can_dispatch_marketing_sync`).
- Support separate `grantPurposes` and `withdrawPurposes` marketing purpose lists and forward `occurredAt` in `processNewsletterWebhookEvent` and `createSupabaseNewsletterWebhookPort` without breaking existing `NewsletterWebhookPort` implementations.
