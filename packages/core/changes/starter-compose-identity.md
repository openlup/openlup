---
kind: fix
audience: npm
---
The starter no longer acts on the store of another directory.

If you use the recipe "Reset an interrupted first install" from the starter guide,
take the current one. The former recipe went on after `./lifecycle down` had
refused, and deleted the volumes of the project that it named. That project could
belong to another store, with its orders. The recipe now stops at the refusal, and
it has no default project name.

Two store directories could use one Compose project, for example when the shell
still exported the `COMPOSE_PROJECT_NAME` of another store. `./lifecycle operator`
then created the first operator of the other store, `./lifecycle down` stopped it,
and `./lifecycle up` in a copy of a store replaced its application.

`up`, `down`, `operator` and `sign-in-code` now refuse with
`starter_runtime_project_other_store` while the project runs the store of another
directory that still exists. The refusal names that directory and says how to
continue the store in a new one without losing data.

`up` also refuses with `starter_compose_storage_unsupported` when a Compose
override or `COMPOSE_FILE` gives the database another data volume. Before, the
installer updated that volume and the application used the original one. Do not
remove the entry before you know which volume holds your orders. The starter
guide describes both cases, under "Keep local stores separate".
