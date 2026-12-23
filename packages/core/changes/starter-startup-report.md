---
kind: fix
audience: npm
---
The local starter checks Docker before startup, names a missing Buildx after a
failed build, and reports startup stages on stderr.

`./lifecycle up` now finds the installer report when Docker Compose prints text
of its own. If the installer succeeded but its report cannot be read, the refusal
is `starter_installation_report_unreadable` and shows what was printed.

The upgrade keeps the volumes of a 1.16.0 store, running or stopped, without a
manual step. Accept `compose.yaml` and the lifecycle files together. Keep the
`volumes` entries unchanged, because Compose offers to delete and recreate a
volume whose settings differ.

One limit of 1.16.0 remains. If a Compose override names another database volume,
the application still uses the original one. After the upgrade, it may then run
on a database without the new migrations, or fail to start. Check this under
"Keep local stores separate" in the starter guide before you change the override.
