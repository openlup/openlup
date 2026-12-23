---
kind: fix
audience: npm
---
The starter judges the stock hold of an order by the database time. Before, an
application clock ahead of PostgreSQL by more than `purchase.reservationMinutes`
refused every purchase, and the recovery worker cancelled fresh orders. A clock
behind kept ended holds and could reopen the payment of an interrupted order
whose hold was over.

Accept the managed `host` files together. No configuration, migration or
installed policy change is required.
