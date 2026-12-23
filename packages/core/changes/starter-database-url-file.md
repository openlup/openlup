---
kind: fix
audience: npm
---
The starter's scheduled and recovery commands (`renewal`, `care`,
`checkout-recovery`, `mail-status`, `mail-reconcile`, `order-evidence`,
`activation-gaps` and `repair-activation`) now accept `--database-url-file`.
Before, they refused a connection string with a password and recommended an
option that they did not have. The host and these commands refuse a file whose
URL names no server or no database.

A `--database-url` for another server beside the mounted Compose credential is
now refused with `starter_runtime_database_address_unsupported`. Before, the
host reported `starter_runtime_database_auth_failed`, although it had made no
connection.

The sign-in page's demonstration hint names the Compose project, so the command
works in a terminal that has no `COMPOSE_PROJECT_NAME`.
