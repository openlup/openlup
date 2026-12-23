---
kind: fix
audience: npm
---
A store restored from a `pg_dump` backup starts and upgrades again. With 1.17.1
and earlier, the migration runner refused every restored database with `object
inventory SHA-256 mismatch`, on the same server or a new one, so
`./lifecycle up` and the next upgrade both failed. The orders, data and rights in
such a database are intact.

Update the packages and start the store again. If you cannot update yet, the
database upgrade guide has SQL that repairs a `qualified-v2` or
`qualified-admin` database. The guide now also names the login that must restore
a backup and what a plain dump leaves out.

A changed constraint, owner or permission is still refused. The migration files,
their checksums and the recorded inventories are unchanged. If your host pins its
own inventory digest for tables or schemas without stored grants, measure that
digest again.

The starter now names this mismatch and the guide section, instead of only its
general installation checklist. That text reaches an existing store with the
starter files upgrade.
