---
kind: fix
audience: npm
---
`./lifecycle mail-reconcile` in the starter compares accepted messages with the
database time. Before, it used the time of the host. A slow host clock skipped
a message whose status check was due and still reported success, and a fast one
checked a message too early. No action is required.
