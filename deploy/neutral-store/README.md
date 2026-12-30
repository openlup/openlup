# Starter application images and local rollback

Status: local image quickstart. Both image-only and local data-bearing
application-image rollback have been exercised. Neither
configuration health nor image rollback establishes a complete live store.
The binder remains application-owned at
[host/bindings.ts](../../examples/neutral-store/host/bindings.ts).

## Qualified published sets

The post-publication [qualification workflow](../../.github/workflows/registry-tutorial.yml)
builds one Linux amd64 OCI archive from the verified target extraction and its
unchanged registry lock. It substitutes the digest-pinned Node 24.24.0 base from
the organization mirror into the released Dockerfile without editing the extraction.
The source tag's commit time fixes `SOURCE_DATE_EPOCH`; implicit provenance and
SBOM generation are disabled. The BOM records the application manifest digest,
platform, image name and base index digest. This is a registry manifest identity;
the local rollback proof below continues to report configuration IDs.

A separate job publishes the retained archive as
`ghcr.io/openlup/neutral-store-starter:<set-version>` with digest preservation.
It verifies archive/BOM equality, refuses an existing tag with another digest,
and requires registry readback equality. Use the BOM's
`ghcr.io/openlup/neutral-store-starter@sha256:<manifest-hex>` reference when selecting
a qualified image. Manual dispatch builds and verifies but skips the publisher
job unless `publish_image` is explicitly true; no write token is minted when it
is false. That run retains only the qualification receipt, with no separate
publication receipt. Release-event qualification publishes. When the publisher
job runs, its final receipt records `published` or `refused` and the registry
readback (null when none was observed). A published image does not prove
a hosted store, data migration, rollback or stable support. See
[distribution evidence](../../docs/platform/DISTRIBUTION_EVIDENCE.md#qualified-application-image)
for the permission boundary, retention and activation limits.

## Prepare a local source proof

Prerequisites: Node 24.24.0, npm 11.21.3, local Docker with Compose supporting
scratch list replacement, and an exact source checkout with matching locally
packed three-package candidates. These are not published release pins. Follow
the starter’s [candidate artifact instructions](../../examples/neutral-store/artifacts/README.md).
Do not substitute floating registry packages.

## Prepare the application

Run from the source checkout. Choose an empty application destination and a
scratch parent outside it. Replace the three absolute tarball paths with the
selected candidate set:

```sh
node examples/neutral-store/extract.mjs .context/scratch/recipe-app
node .context/scratch/recipe-app/lifecycle.mjs candidate /absolute/core.tgz /absolute/outbox.tgz /absolute/platform.tgz
```

Candidate import verifies equal versions, records SHA-256 identities and generates
the lockfile. Proofs build scratch copies and never edit the source starter.
The [public-reference descriptor](../oci/public-reference.Dockerfile) serves
read-only reference pages and is unrelated to this application image.

## Exercise local rollback with data

```sh
node deploy/neutral-store/prove.mjs edge .
node --test deploy/neutral-store/prove.test.mjs
node deploy/neutral-store/prove.mjs data-rollback .context/scratch/recipe-app .context/scratch/recipe-proof
```

The data proof uses the starter’s lifecycle sequence: its Dockerfile build, its
Compose database, its one-shot `lifecycle.mjs install` with the packaged migration
history and demonstration seed, then its application with the restricted runtime
URL. A scratch override accompanies all four operations; the source Compose file
is unchanged. The demonstration database has no published port. Application
publication uses one chosen loopback port for the entire run.

Before A is built, scratch owned configuration receives a loopback publicOrigin.
All health and write requests send its configured Host; writes also send Origin,
`X-Starter-Request: 1`, JSON content type and an Idempotency-Key. The proof observes
the starter’s `starter_local_host_required` refusal for an ordinary loopback Host
that differs from the configured authority.

Under A, `partners.submit` writes a fictional inquiry and returns its reference.
B changes only an owned English copy string, then replaces only the application
on the same volume. Replaying the first command must return its original reference;
B writes a second inquiry. Restoration starts the original A by immutable image
ID, replays both commands and requires both original references. Read-only SQL
through the disposable database’s internal local socket also requires exactly
the two records, unchanged seeded catalogue counts and an identical applied-ledger
row count and SHA-256 content hash, including execution timestamps.

Each phase prints its running `sha256:` image ID, ledger observations and row
counts. These local OCI configuration digests describe this source proof; qualified
published sets use the manifest digest recorded in their BOM.
A and B must differ and restored A must equal the original exactly. The final
result records the operation, command keys, references and unchanged package-input
hashes. The proof refuses a non-local Docker context. Runs share an exclusive
local lock; project names and labels are unique. Cleanup removes proof containers,
networks, volumes, built images and scratch copies, also on failure. Failed cleanup
exits nonzero; the prepared application remains for inspection.

The starter's isolated, loopback-only proof uses SCRAM for the application
database login. The disposable demonstration does not qualify a hosted
database, TLS or a production deployment.

The proof covers an application-image swap over an unchanged schema and package
set, for the two records it wrote. It says nothing about rolling back a package
or schema upgrade. The [compatibility lifecycle](../../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility)
requires additive expansion, compatible code, resumable backfill and a later
contracting release. Code rollback must work with the expanded schema; it does
not restore the old schema or undo backfill, and destructive down migrations
are not a rollback plan. The [application CLI](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#application-command-line-tooling)
plans/applies application files without installing packages or running migrations;
its schema-range check and read-only diagnosis do not prove SQL compatibility.

## Retained image-only proof

```sh
node deploy/neutral-store/prove.mjs rollback .context/scratch/recipe-app .context/scratch/recipe-proof
node deploy/neutral-store/prove.mjs digest <A-image-ID> <B-image-ID> <restored-A-image-ID>
```

Replace the angle-bracket placeholders before running. This earlier subcommand
builds A and B and restores A using configuration health only. It runs no Compose
installation or database and establishes no data preservation. Its executed
2026-11-02 result is recorded in the [part 1 task](../../docs/platform/plans/oss-m19-recipes.md).

The Edge check requires zero runtime imports/configuration hooks in starter and
recipe source, including recipe prose. Generated dependencies/artifacts/build
output and test instruments are excluded. Pure tests plant imports and hooks
and require refusal. This is a bounded source check, not a general code analyser.
System fonts remain the presentation choice. This starter selects sandbox payments.
The native rail can compose the reference card provider through the explicit
[host composition](../../examples/neutral-store/host/provider-portable.ts), with
the complete database catalogue and host-owned configuration. Real-payment,
method-setup and card-replacement actions remain unconfigured in this starter.
The native rail uses provider profiles; a third provider is added by a declaration plus an adapter.
The supplied portable composition covers the reference card provider only.
This local recipe does not qualify a production deployment. Use the
[supported release composition](../../.github/INSTALL_SUPPORT_POLICY.md) for installation support.

## Portable container blueprints

Declarative deployment blueprints for the unchanged starter container image (`OPENLUP_ROLE` entrypoint with `/healthz`, `OPENLUP_TRUSTED_PROXY=private-cidr`, persistent `OPENLUP_DATA_DIR`, and PostgreSQL 16) live under:

- [Railway blueprint and guide](../railway/README.md) ([`railway.json`](../railway/railway.json))
- [Render blueprint and guide](../render/README.md) ([`render.yaml`](../render/render.yaml))

Verify the starter `Dockerfile` and portable blueprint manifests offline:

```sh
node deploy/neutral-store/prove.mjs blueprints .
node --test deploy/neutral-store/prove.test.mjs
```

## Current limits

The local Compose proof above exercises only the disposable demonstration
database; external PostgreSQL 16 deployment uses the qualified-admin
`OPENLUP_ROLE=install` path documented in the Railway and Render blueprint
guides and does not by itself establish production qualification.
See the [starter’s limits](../../packages/core/docs/guide/reference/limits.md).

## Executed data proof

The local A → B → A data run passed with both original partner references,
unchanged ledger and catalogue observations, configured Host health and the
observed ordinary-loopback Host refusal. Cleanup passed. Exact commands, image
IDs, hashes and output are in [the task record](../../docs/platform/plans/oss-m19-recipes2.md).
