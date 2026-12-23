---
kind: feature
audience: npm
---

The starter now runs its recurring jobs by itself. `./lifecycle up`, the `start` package script and the production image start one background worker beside the host. It writes order mail, posts pending tax sales, runs subscription care and checkout recovery, and renews due subscriptions. Two hosts on one database never charge a renewal twice, and a worker that crashes starts again. The output of the host, for example `docker logs`, shows one line when the result of a job changes, when the worker stops and when a pass does not end. `./lifecycle up` says whether a worker runs. The host needs a direct database connection or a pooler in session mode, because the jobs hold session locks.

If the worker's process ends before the store saved the reference of a renewal payment, that renewal waits and is not charged again. Nothing names that renewal by itself: a renewal pass by hand lists it with the reason `prepared_attempt_ack_missing` (see "Run a bounded background pass" in the starter guide for the command), and a person must check it at the provider.

Renewals stay off by default, because a renewal charges a customer who is not present. While they are off, `./lifecycle up` says that no subscription is charged again and names the file with the switch. To switch them on, set `enabled: true` there and start the store again. From that start the worker charges due subscriptions without a further command.

An existing application gets the worker when its start command passes `--worker` to `host/server.ts`. `./lifecycle up` passes it after the upgrade. Stop your own scheduler for `renewal`, `care` and `checkout-recovery` then, or keep it and start the host without the option.
