---
kind: fix
audience: npm
---
The local starter checks Docker before startup, names a missing Buildx after a
failed build, reports startup stages on stderr and recovers an interrupted
lifecycle lock. It refuses a selected port that another program holds.

`./lifecycle up` now finds the installer report when Docker Compose prints text
of its own. If the installer succeeded but its report cannot be read, the refusal
is `starter_installation_report_unreadable` and shows what was printed.

A store from 1.16.0 starts on its existing volumes, running or stopped, without a
manual step. Accept `compose.yaml` and the lifecycle files together. Keep the
`volumes` entries unchanged, because Compose offers to delete and recreate a
volume whose settings differ.
