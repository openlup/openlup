---
kind: feature
audience: npm
---
The starter can now back up and restore its bundled database.
`./lifecycle backup` writes one checked file while the shop runs, and never
replaces an earlier one. `./lifecycle restore <file>` loads the backup beside the
current database and installs it there before the shop stops. It keeps the
previous database under a dated name, and `./lifecycle restore --back` brings it
back. The backup file and the store directory move a store to another server.

A restored store does not know the payments and cancellations after its backup.
It therefore starts with its recurring jobs on hold: it charges no renewal and
sends no order mail until you release them. See “After a restore” in the database
upgrade guide.

The file contains customer data and is readable only by its owner. The commands
work only on the store in the current directory. For an external database, they
refuse and name the general backup steps. An existing store receives the
commands with the starter files upgrade, followed by one `./lifecycle up`.
