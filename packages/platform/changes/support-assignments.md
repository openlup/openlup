---
kind: feature
audience: npm
---
Stores can assign support exceptions to staff without an external ticket system.
A case starts with the duty lead. An active administrator can claim it, transfer
it to a colleague who accepts it, and see its deadline and history. A case that
misses its deadline moves to a second administrator, the escalation contact,
once for that deadline. It also moves there when its owner is no longer an
active administrator. Only that contact can extend a deadline, and a reason is
required.

Migration: Apply `20261219231811_support_assignments.sql` before the updated
host and care worker, including when you keep an external ticket system. Both
call functions from this migration. Without it:

- **Exceptions** shows up to 25 cases with unknown ownership. With more cases
  the list does not open and returns `support_queue_unavailable`.
- The care pass ends with `support_assignment_unavailable`, even when
  `subscriptionCare.enabled` is `false`.

The list has the same limit in a store with assignment enabled when the duty
lead or the escalation contact is no longer an active administrator. Without an
active escalation contact the care pass fails too. Without an active duty lead
it leaves new cases unassigned. Before you remove either administrator, ask the
database owner to update the roster row.

The migration adds two tables, their functions and triggers on the payment
event, shipment, accounting document, document request, document delivery and
stock wait tables. It assigns no existing cases. Without a row for your store in
`public.support_assignment_roster`, the external ticket stays authoritative.

To opt in, have the database owner add one roster row with your configuration
ID, a duty lead (`lead_id`) and a different escalation contact
(`supervisor_id`). Both must be active administrators. Then schedule the care
pass for that store. With Compose, run it in the application container:

```sh
docker compose --project-name "$PROJECT" exec -T application \
  ./lifecycle care --configuration "$CONFIGURATION"
```

Outside the container, add `--database-url "$RUNTIME_URL"`. To change a shift,
update the roster row. Do not delete and reinsert it.
