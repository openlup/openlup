---
kind: fix
audience: npm
---

The recurring jobs of the starter now act only for their own store. Both demos accept the same database, so the worker or a command of one demo could charge the subscriptions of the other one, sign its order mail and close its checkouts. While the database has active or paused subscriptions of another demo, `renewal`, `care`, `checkout-recovery` and `repair-activation` now refuse with `starter_other_store_active`, act on no order or subscription and name the configuration that sold them. The commands exit with an error, and the worker prints the reason. A checkout recovery that you switched off still does nothing and exits without an error. Order mail and tax posting of the other demo wait for its own worker. The ownership notes of the starter list what the running store can still do with orders and staff messages of a demo without such subscriptions.

`./lifecycle up` now refuses to add a second demo to a database, before the migrations, and names the installed one. If you started your store with `--configuration`, pass it at each start. A database that already has both demos still upgrades.

If such a database has active or paused subscriptions of both demos, no job runs for either after the upgrade: no renewal, no order mail and no tax posting. Cancel the subscriptions of one demo, with the host started for that configuration, or leave the database and start in a fresh directory with its own project name and port. The refusal says the same.

A database with one store works as before. Receipts that the wrong demo already signed are not sent again. If you use both demos, run each one from its own directory with its own project name and port.
