---
kind: fix
audience: npm
---
The starter's operator panel and the buyer's account now show when an order is
already paid but its subscription is not active or lacks its renewal terms. The
buyer sees "Already paid. Do not pay again." The operator is told not to collect
again and to check the order with `./lifecycle activation-gaps`. The
**Exceptions** list includes orders that lack only their renewal terms. The
payment retry view shows the original order and amount, and no longer keeps a
queued retry on screen after the payment settled. Nothing is repaired or charged
automatically.
