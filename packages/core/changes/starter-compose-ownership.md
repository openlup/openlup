---
kind: fix
audience: npm
---
The local starter checks Docker and Buildx and reports startup stages on
stderr. Both `./lifecycle up` and `./lifecycle down` verify project and storage
ownership, including stopped containers. Application startup now uses the
same Compose files as the installer.

Keep the original containers attached and preserve `.context` during upgrade.
Accept the managed `compose.yaml` and lifecycle updates together. Reconcile
custom overrides with the named mounts and workspace labels. Set
`COMPOSE_FILE` in the shell with `compose.yaml` first. Retry from the original
directory with the same project and port. If ownership cannot be verified,
restore a matching backup. Give another demo a separate project, volumes
and port. No installed policy changes are required.
