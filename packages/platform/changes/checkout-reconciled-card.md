---
kind: action_required
audience: npm
---
### Finish activation when reconciliation settles a test card first

- A scoped test checkout can attach the original card when its signed success arrives after reconciliation. The original settlement stays in place. A payment read alone cannot supply a reusable card.

Migration: Apply the updated platform migration catalogue. Inspect pending paid orders with `activation-gaps`. Retry activation on the original order only after verified card evidence arrives. The migration does not replay orders or charge customers.
