---
kind: feature
audience: npm
---
Stores can assign support exceptions to staff without an external ticket
system. A case starts with the duty lead. An active administrator can claim it,
transfer it to a colleague who accepts it, and see its deadline and history.
A case that misses its deadline moves to a second administrator, the escalation
contact, once for that deadline. Only that contact can extend a deadline, and a
reason is required.

Migration: Apply `20261219231811_support_assignments.sql` before the updated
host and care worker, including when you keep an external ticket system. The
updated **Exceptions** list calls a function from this migration. Without it,
case ownership is unknown and paging fails with `support_queue_unavailable`.

The migration adds two tables, their functions and triggers on the payment
event, shipment, accounting document, document request, document delivery and
stock wait tables. It assigns no existing cases. Without a row for your store
in `public.support_assignment_roster`, the external ticket stays authoritative.

To opt in, have the database owner add one roster row with your configuration
ID, a duty lead (`lead_id`) and a different escalation contact
(`supervisor_id`). Both must be active administrators.
Schedule `./lifecycle care --configuration "$CONFIGURATION"` for that store.
To change a shift, update that row. Do not delete and reinsert it.
