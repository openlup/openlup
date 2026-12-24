---
kind: feature
audience: npm
---

The starter can hold its recurring jobs after a restore. A restored database does not know what happened after its backup, so its jobs could charge a renewal that was already paid, or a customer who had cancelled. While the jobs are held, no renewal, automatic resume, reminder, order mail or recurring tax posting runs. The worker, the commands and an authenticated `/api/cron/<instanceKey>` call answer `starter_jobs_held`. The shop still sells and takes payment events.

`./lifecycle jobs` shows what waits and what the release would charge. `./lifecycle jobs release <held-since>` releases the jobs. It refuses while a database that a restore put aside has a later next date, a cancellation, a pause or a payment that this store lacks. See “Release held recurring jobs” in the background jobs guide.

No store is held after an upgrade, and a store that was never restored works as before. The first `./lifecycle up` after the upgrade replaces the database container once, with the same data, because its login rules changed.
