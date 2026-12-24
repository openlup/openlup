---
kind: fix
audience: npm
---

The recurring jobs of the starter now act only for their own store. Both demos accepted the same database, so the worker or a command of one demo could charge the subscriptions of the other one, sign its order mail and post its sales. Now `renewal`, `care` and `checkout-recovery` leave the subscriptions, mail and tax posting of another demo to that demo's own worker, and do their own work as before. The ownership notes of the starter list what two demos in one database still share.

`./lifecycle up` now refuses to add a second demo to a database, before the migrations, and names the installed one. If you started your store with `--configuration`, pass it at each start. A database that already has both demos still upgrades. A host works for one demo, so run the jobs of the other one with its `--configuration`, or start a host for it.

A database with one store works as before. Receipts that the wrong demo already signed are not sent again. For a new second demo, use a separate directory with its own project name and port.
