---
kind: fix
audience: npm
---
An automatic renewal with a prepared payment attempt now returns
`awaiting_provider` when the original payment channel is unavailable.
Restore that channel to reconcile the original attempt on a later run.
