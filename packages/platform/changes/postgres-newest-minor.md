---
kind: fix
audience: npm
---
A new platform schema installs on PostgreSQL 16.16 again. With 1.17.0 and
earlier, PostgreSQL 16.16 and 17.12 stopped the installation at
`20261129160026_commerce_orders_tax_columns.sql` with `cannot alter table
"commerce_orders" because function catalog_order_line_sum_acceptance(...) uses
its row type`. PostgreSQL 16.15 and older 16 releases are not affected.

If you cannot update yet, create the database on PostgreSQL 16.15. If an
installation has stopped with this error, keep the database, update the packages
and run the migrations again: they continue from the stopped step. A database
that already has the 1.16.0 or 1.17.0 schema can move to 16.16 now.

The migration files, their checksums and the final schema are unchanged.

A new installation on another major version, such as PostgreSQL 17, is now
refused before the first migration. Before, PostgreSQL 17.11 and earlier 17
releases were refused only after all of them had run, and 17.12 stopped at the
step above. `status()` and a dry run on an empty database now refuse as well. An
existing database keeps its behaviour.
