---
kind: feature
audience: npm
---

The starter now runs its recurring jobs by itself. `./lifecycle up`, the `start` package script and the production image start one background worker beside the host. It writes order mail, posts pending tax sales, runs subscription care and checkout recovery, and renews due subscriptions. Two hosts on one database never do the same work twice, and a worker that crashes starts again. The operator panel shows its state under Diagnostics.

Renewals stay off by default, because a renewal charges a customer who is not present. While they are off, `./lifecycle up` and the operator panel of a store that sells subscriptions say that no subscription is charged again. To switch them on, set `enabled: true` in `owned/renewal.config.ts`.

An existing application gets the worker when its start command passes `--worker` to `host/server.ts`. Stop your own scheduler for `renewal`, `care` and `checkout-recovery` then, or keep it and leave the option out.
