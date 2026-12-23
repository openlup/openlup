---
kind: fix
audience: npm
---
When a card is refused in an unattended renewal, the starter's test transport
passes recognized issuer advice and decline codes to the payment adapter.
Advice takes precedence: `do_not_try_again` blocks a retry even with
`insufficient_funds`. Provider messages and identifiers are discarded. A network
failure or a generic SDK error leaves the payment unknown. Reconcile the
original attempt before any further charge. This applies to the provider test
account profile of the starter.
