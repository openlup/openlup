---
kind: feature
audience: npm
---
The starter can now back up and restore its bundled database.
`./lifecycle backup` writes one checked file while the shop runs, and never
replaces an earlier one. `./lifecycle restore <file>` loads and checks the
backup beside the current database before the store uses it, and keeps the
previous database under a dated name. The same file and the store directory move
a store to another server.

The file contains customer data and is readable only by its owner. The commands
work only on the store in the current directory. For an external database, they
refuse and name the general backup steps. An existing store receives the
commands with the starter files upgrade, followed by one `./lifecycle up`.
