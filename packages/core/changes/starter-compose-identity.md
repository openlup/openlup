---
kind: fix
audience: npm
---
The starter no longer acts on the store of another directory.

Two store directories could use one Compose project, for example when the shell
still exported the `COMPOSE_PROJECT_NAME` of another store. `./lifecycle operator`
then created the first operator of the other store, `./lifecycle down` stopped it,
and `./lifecycle up` in a copy of a store replaced its application.

`up`, `down`, `operator` and `sign-in-code` now refuse with
`starter_runtime_project_other_store` while the project runs the store of another
directory that still exists. To continue a store in a new directory, run
`./lifecycle down` in the old one first. That keeps the data.

`up` also refuses with `starter_compose_storage_unsupported` when a Compose
override or `COMPOSE_FILE` gives the database another data volume. Before, the
installer updated that volume and the application used the original one. Find the
volume that holds your orders before you remove the entry. The starter guide
describes how, under "Keep local stores separate".
