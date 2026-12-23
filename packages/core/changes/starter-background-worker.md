---
kind: feature
audience: npm
---

The starter now runs its recurring jobs by itself. `./lifecycle up`, the `start` package script and the production image start one background worker beside the host. It writes order mail, posts pending tax sales, runs subscription care and checkout recovery, and renews due subscriptions. Two hosts on one database never charge a renewal twice, and a worker that crashes starts again. The operator panel shows its state and the end of each job's last run under Diagnostics. The host needs a direct database connection or a pooler in session mode, because the jobs hold session locks.

If the worker's process ends after the provider took a charge and before the store saved the payment reference, that renewal waits and is not charged again. The store gives no notice of it yet, so a person must check the payment at the provider.

Renewals stay off by default, because a renewal charges a customer who is not present. While they are off, `./lifecycle up` and the operator panel of a store that sells subscriptions say that no subscription is charged again. To switch them on, set `enabled: true` in `owned/renewal.config.ts` and start the store again. From that start the worker charges due subscriptions without a further command.

An existing application gets the worker when its start command passes `--worker` to `host/server.ts`. `./lifecycle up` passes it after the upgrade. Stop your own scheduler for `renewal`, `care` and `checkout-recovery` then, or keep it and start the host without the option. The operator panel of a host without the worker says that this host runs no background work and names what must run instead.
