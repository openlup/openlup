# Changelog history

Status: historical record, 2026-11-11.

Releases moved verbatim out of the packed `CHANGELOG.md`, which keeps the current release and the two previous ones.

## [1.26.0]

- Publishable on the npm `latest` dist-tag as `1.26.0`, from tag
  `openlup-outbox-v1.26.0`.

Use the matching `@openlup/core@1.26.0` peer. Outbox keeps its 1.25.0 runtime, exports and SQL.

## [1.25.0]

- Publishable on the npm `latest` dist-tag as `1.25.0`, from tag
  `openlup-outbox-v1.25.0`.

## [1.24.0]

- Publishable on the npm `latest` dist-tag as `1.24.0`, from tag
  `openlup-outbox-v1.24.0`.

## [1.23.0]

- Publishable on the npm `latest` dist-tag as `1.23.0`, from tag
  `openlup-outbox-v1.23.0`.
- Outbox keeps the runtime, exports, and SQL from `1.22.0`, with `@openlup/core` pinned to `1.23.0`.

## [1.22.0]

- Publishable on the npm `latest` dist-tag as `1.22.0`, from tag
  `openlup-outbox-v1.22.0`.

Forward `OutboxHandlerExecutionContext` through `composeHandlers`, isolate per-row `markProcessed`, `markFailed`, and `releaseUnprocessed` store errors in the drain loop (reporting them via `markErrors` and `failures` while continuing healthy rows), and discard malformed payloads from `withPayloadSchema` with `outbox_payload_invalid` instead of retrying them.

Migration: `withPayloadSchema` now returns `{ kind: "discard", reason: "outbox_payload_invalid" }` instead of `retry` when schema validation fails, and `OutboxDispatchRunResult` adds optional `markErrors?: number`.

## [1.21.0]

- Publishable on the npm `latest` dist-tag as `1.21.0`, from tag
  `openlup-outbox-v1.21.0`.
- Outbox keeps the runtime, exports, and SQL from `1.14.0`, with `@openlup/core` pinned to `1.21.0`.

## [1.20.0]

- Publishable on the npm `latest` dist-tag as `1.20.0`, from tag
  `openlup-outbox-v1.20.0`.

## [1.19.0]

- Publishable on the npm `latest` dist-tag as `1.19.0`, from tag
  `openlup-outbox-v1.19.0`.

### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/outbox` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception.

Migration: Previously `@openlup/outbox` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`). Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).

## [1.18.0]

- Publishable on the npm `latest` dist-tag as `1.18.0`, from tag
  `openlup-outbox-v1.18.0`.

## [1.17.1]

- Publishable on the npm `latest` dist-tag as `1.17.1`, from tag
  `openlup-outbox-v1.17.1`.

## [1.17.0]

- Publishable on the npm `latest` dist-tag as `1.17.0`, from tag
  `openlup-outbox-v1.17.0`.

## [1.16.0]

- Publishable on the npm `latest` dist-tag as `1.16.0`, from tag
  `openlup-outbox-v1.16.0`.

## [1.15.0]

- Publishable on the npm `latest` dist-tag as `1.15.0`, from tag
  `openlup-outbox-v1.15.0`.

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-outbox-v1.14.0`.

- Add experimental `AggregateOutboxStore`, `OutboxBatchClaimOutcome`, `runImmediateAggregateDrain`, `createPostgresAggregateOutboxStore`, `resolvePostgresOutboxSchemaVersion`, and `POSTGRES_OUTBOX_AGGREGATE_SCHEMA` on `@openlup/outbox` and `@openlup/outbox/postgres` backed by canonical SQL migration `sql/0003_outbox_claim_aggregate_batch.sql`, leaving `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` unchanged for 1.x compatibility.
- Support optional atomic `admitAndClaimAggregateBatch` in `runImmediateAggregateDrain` so pause/identity verification and batch claiming share one committed transaction before handler I/O without wrapping self-fenced immediate drains in an outer job lease, and require a single shared composed handler registry across scheduled and immediate drains.

Migration: Apply `sql/0003_outbox_claim_aggregate_batch.sql` before calling `createPostgresAggregateOutboxStore` or `runImmediateAggregateDrain`. Existing `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` callers require no schema changes until adopting aggregate-scoped immediate drains.

- Add `@experimental` per-run immutable runtime configuration resolution (`resolveOutboxRunConfig`, `resolveImmediateRunConfig`), `maxEventsPerRun` total-run cap (preserving `batchSize` strictly per batch), `configRevision` telemetry, and `OutboxFactoryPorts.checkBatchAdmission` per-batch admission gating to `@openlup/outbox`.

- Fix `@openlup/outbox` `runImmediateAggregateDrain` to invoke `store.admitAndClaimAggregateBatch` as a bound method preserving `this`, and update `runOutboxDrainLoop` to count terminal `status === "discarded"` outcomes as progress so subsequent aggregate events keep draining across underfull batches.

Migration: None required.

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-outbox-v1.13.0`.
- Ships the same runtime exports and SQL schema as `1.12.0`.

Migration: None required; install or upgrade alongside `@openlup/core@1.13.0` and `@openlup/platform@1.13.0`.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-outbox-v1.12.0`.

## [1.11.0]

- Publishable on the npm `latest` dist-tag as `1.11.0`, from tag
  `openlup-outbox-v1.11.0`.

## [1.10.0]

- Publishable on the npm `latest` dist-tag as `1.10.0`, from tag
  `openlup-outbox-v1.10.0`.

## [1.9.0]

- Publishable on the npm `latest` dist-tag as `1.9.0`, from tag
  `openlup-outbox-v1.9.0`.

## [1.8.0]

- Publishable on the npm `latest` dist-tag as `1.8.0`, from tag
  `openlup-outbox-v1.8.0`.

## [1.7.0]

- Publishable on the npm `latest` dist-tag as `1.7.0`, from tag
  `openlup-outbox-v1.7.0`.

## [1.6.0]

- Publishable on the npm `latest` dist-tag as `1.6.0`, from tag
  `openlup-outbox-v1.6.0`.

## [1.5.1]

- Publishable on the npm `latest` dist-tag as `1.5.1`, from tag
  `openlup-outbox-v1.5.1`.

- The package README now opens with what the outbox gives your application, summarizes the 1.5.0 changes, and has a sharper npm description and keywords. No code, API or schema changes.

## [1.5.0]

- Publishable on the npm `latest` dist-tag as `1.5.0`, from tag
  `openlup-outbox-v1.5.0`.

## [1.4.0]

- Publishable on the npm `latest` dist-tag as `1.4.0`, from tag
  `openlup-outbox-v1.4.0`.

- `composeIndependentHandlers` composes same-event destinations with separate durable receipts, bounded concurrency, deterministic outcomes and an explicit acknowledgement metadata projection.

Adds `sql/0002_outbox_active_partial_indexes.sql` to
`@openlup/outbox` (registered in `sql/manifest.json`) with three partial indexes
scoped to active `public.outbox_events` rows (`pending`, `processing`, `failed`).

Migration: apply `sql/0002_outbox_active_partial_indexes.sql` after
`sql/0001_outbox.sql`. The migration is additive and idempotent
(`CREATE INDEX IF NOT EXISTS`).

## [1.3.0]

- Publishable on the npm `latest` dist-tag as `1.3.0`, from tag
  `openlup-outbox-v1.3.0`.

- Scope `@openlup/outbox` `.api.md` declaration snapshots to each subpath's own exported declarations without changing any exported runtime or type symbol.

Migration: No application changes required. Snapshot scoping does not alter public exports. It removes cross-subpath duplicates from generated `.api.md` snapshots.

- Add optional `snoozeScope?: "all" | "event_type"` (`OutboxSnoozeScope`) on `OutboxDispatchConfig` so workers can isolate `{ kind: "snooze" }` circuit-breaking to the snoozed event type and affected aggregates without starving unrelated event types.

## [1.2.0]

- Publishable on the npm `latest` dist-tag as `1.2.0`, from tag
  `openlup-outbox-v1.2.0`.

## [1.1.0]

- Publishable on the npm `latest` dist-tag as `1.1.0`, from tag
  `openlup-outbox-v1.1.0`.

## [1.0.0]

- Publishable on the npm `latest` dist-tag as `1.0.0`, from tag
  `openlup-outbox-v1.0.0`.

Declare per-subpath stable, experimental and test-support policies for the coherent 1.0.0 package set. Stable APIs follow SemVer with open unions and literal sets; symbols tagged `@experimental` remain outside the stable promise. Consumer evidence is explicitly first-party.

Migration: keep a default branch for unknown union and literal-set values. Check the generated maturity table for experimental and test-support subpaths before upgrading. No runtime behavior or package export changes.
- Allow intentional API snapshot updates with a new or modified package change fragment; retain changed `CHANGELOG.md` as a legacy route. Fragment contents are validated during release preparation.

## [0.43.0]

- Publishable on the npm `latest` dist-tag as `0.43.0`, from tag
  `openlup-outbox-v0.43.0`.

- Republish unchanged Outbox runtime, exports and SQL with the complete `0.43.0`
  package set and exact `@openlup/core@0.43.0` peer.
## [0.42.0]

- Publishable on the npm `latest` dist-tag as `0.42.0`, from tag
  `openlup-outbox-v0.42.0`.

- Republish unchanged Outbox runtime, exports and SQL with the complete `0.42.0`
  package set.
## [0.41.0]

- Publishable on the npm `latest` dist-tag as `0.41.0`, from tag
  `openlup-outbox-v0.41.0`.

- Republish unchanged Outbox runtime, exports and SQL with the complete
  `0.41.0` package set and exact `@openlup/core@0.41.0` peer.
## [0.40.0]

- Publishable on the npm `latest` dist-tag as `0.40.0`, from tag
  `openlup-outbox-v0.40.0`.

- Stop shipping `AGENT_CONTEXT.md`. Use core's `openlup-context` and the reader guide shipped in `@openlup/core`.

Skip payload compaction while an owner pins `metadata.retainPayload=true`, retaining unresolved downstream evidence without blocking unrelated terminal pruning. Removing the pin remains the obligation owner's responsibility.
## [0.39.0]

- Publishable on the npm `latest` dist-tag as `0.39.0`, from tag
  `openlup-outbox-v0.39.0`.

- Republish unchanged Outbox runtime, exports and SQL with the complete
  `0.39.0` package set and exact `@openlup/core@0.39.0` peer.
## [0.38.0]

- Publishable on the npm `latest` dist-tag as `0.38.0`, from tag
  `openlup-outbox-v0.38.0`.

- Declare npm `keywords`, a `homepage` pointing at the package README in the
  source repository, and the issue tracker as `bugs`, so registry search and
  package pages lead to the documentation and to issue reports.

- Export `./package.json`, so tooling and agents can read the installed
  version and metadata with `import.meta.resolve("@openlup/outbox/package.json")` or
  a JSON import. It adds no code entry point.
## [0.37.0]

- Publishable on the npm `latest` dist-tag as `0.37.0`, from tag
  `openlup-outbox-v0.37.0`.

- Ship declaration maps that navigate to the packaged TypeScript sources,
  consumer-first installation guidance and release-tagged agent source citations.
- Allow Node `>=24` while
  retaining Node 24 for contributor verification. Pin exact package versions and
  upgrade the OpenLup set together.

- Republish unchanged Outbox runtime, exports and SQL with the complete
  `0.37.0` package set and exact `@openlup/core@0.37.0` peer. Core now recognizes
  the already-emitted settlement event; handler selection remains host-owned.
## [0.36.0]

- Publishable on the npm `latest` dist-tag as `0.36.0`, from tag
  `openlup-outbox-v0.36.0`.
## [0.35.0]

- Publishable on the npm `latest` dist-tag as `0.35.0`, from tag
  `openlup-outbox-v0.35.0`.
## [0.34.0]

- Publishable on the npm `latest` dist-tag as `0.34.0`, from tag
  `openlup-outbox-v0.34.0`.

- Republish with the complete `0.34.0` package set and an exact
  `@openlup/core@0.34.0` peer. Outbox runtime, exports and SQL are unchanged.
## [0.33.0]

- Publishable on the npm `latest` dist-tag as `0.33.0`, from tag
  `openlup-outbox-v0.33.0`.

- Republish unchanged runtime, exports and SQL with the coherent package set;
  the exact Core peer advances to `0.33.0`.
## [0.32.0]

- Publishable on the npm `latest` dist-tag as `0.32.0`, from tag
  `openlup-outbox-v0.32.0`.

- Document `readOutboxDispatchConfig`'s default environment prefix and bounded
  parsing, and clarify that queue diagnostics are an optional host port, in the
  API reference; those clarifications change no runtime behavior or API export.
- Package a root `AGENT_CONTEXT.md` with excerpts of canonical outbox guidance,
  source paths, line ranges and excerpt digests. Core's installed offline
  `openlup-context` command can find it; check the cited source before relying
  on an excerpt. It adds no dependency or runtime activation.
## [0.31.0]

- Publishable on the npm `latest` dist-tag as `0.31.0`, from tag
  `openlup-outbox-v0.31.0`.

## [0.30.0]

- Publishable on the npm `latest` dist-tag as `0.30.0`, from tag
  `openlup-outbox-v0.30.0`.

## [0.29.0]

- Publishable on the npm `latest` dist-tag as `0.29.0`, from tag
  `openlup-outbox-v0.29.0`.
## [0.28.0]

- Publishable on the npm `latest` dist-tag as `0.28.0`, from tag
  `openlup-outbox-v0.28.0`.

## [0.27.0]

- Publishable on the npm `latest` dist-tag as `0.27.0`, from tag
  `openlup-outbox-v0.27.0`.
## [0.26.0]

- Publishable on the npm `latest` dist-tag as `0.26.0`, from tag
  `openlup-outbox-v0.26.0`.
## [0.25.0]

- Publishable on the npm `latest` dist-tag as `0.25.0`, from tag
  `openlup-outbox-v0.25.0`.
## [0.24.0]

- Publishable on the npm `latest` dist-tag as `0.24.0`, from tag
  `openlup-outbox-v0.24.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.23.0` as part of the complete `0.24.0` package set.

Migration: upgrade the complete set together for exact internal peers; outbox introduces no API or schema migration.
## [0.23.0]

- Publishable on the npm `latest` dist-tag as `0.23.0`, from tag
  `openlup-outbox-v0.23.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.22.0` as part of the complete `0.23.0` package set.

Migration: upgrade the complete set together for exact internal peers; outbox introduces no API or schema migration.
## [0.22.0]

- Publishable on the npm `latest` dist-tag as `0.22.0`, from tag
  `openlup-outbox-v0.22.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.21.0` as part of the complete `0.22.0` package set.

Migration: upgrade the complete set together; outbox introduces no API or schema migration in this release.
## [0.21.0]

- Publishable on the npm `latest` dist-tag as `0.21.0`, from tag
  `openlup-outbox-v0.21.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.20.0` as part of the complete `0.21.0` package set.

Migration: upgrade the complete set together; outbox introduces no API or schema migration in this release.

## [0.20.0]

- Publishable on the npm `latest` dist-tag as `0.20.0`, from tag
  `openlup-outbox-v0.20.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.19.0` as part of the complete `0.20.0` package set.

Migration: upgrade the complete set together; outbox introduces no API or schema migration in this release.
## [0.19.0]

- Publishable on the npm `latest` dist-tag as `0.19.0`, from tag
  `openlup-outbox-v0.19.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.18.0` as part of the complete `0.19.0` package set.

Migration: upgrade the complete set together; outbox introduces no API or schema migration in this release.

## [0.18.0]

- Publishable on the npm `latest` dist-tag as `0.18.0`, from tag
  `openlup-outbox-v0.18.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.17.0`
  with the exact `@openlup/core` `0.18.0` peer pin in the complete set.

Migration: upgrade core and outbox together to `0.18.0`; no outbox API or schema
migration is introduced.

## [0.17.0]

- Publishable on the npm `latest` dist-tag as `0.17.0`, from tag
  `openlup-outbox-v0.17.0`.

- Republish with the exact `@openlup/core` `0.17.0` peer pin; APIs, runtime
  behavior and shipped SQL are unchanged from `0.16.0`.

Baseline evidence (2026-10-20): published `0.16.0` tarball 38,673 packed bytes,
SHA256 `1219a95952ae1dd8a7ceee80ad58b8ab5a9501527d5e20194b4c4db43d031ebd`.
The initial `0.16.0` release-gates baseline is retained under S1 option B.

## [0.16.0]

- Publishable on the npm `latest` dist-tag as `0.16.0`, from tag
  `openlup-outbox-v0.16.0`.

- Republish with the exact `@openlup/core` `0.16.0` peer pin; Outbox APIs, runtime behavior and shipped SQL are unchanged.

## [0.15.0]

- Publishable on the npm `latest` dist-tag as `0.15.0`, from tag
  `openlup-outbox-v0.15.0`.

- Republish with the exact `@openlup/core` `0.15.0` peer pin in the set that adds `@openlup/platform`; Outbox APIs, runtime behavior and shipped SQL are unchanged.

## [0.14.0]

- Publishable on the npm `latest` dist-tag as `0.14.0`, from tag
  `openlup-outbox-v0.14.0`.

- Republish with the exact `@openlup/core` `0.14.0` peer pin; Outbox APIs, runtime behavior and shipped SQL are unchanged.

## [0.13.1]

- Publishable on the npm `latest` dist-tag as `0.13.1`, from tag
  `openlup-outbox-v0.13.1`.

- Build the exact workspace core peer before packing outbox on a fresh publication runner. The `0.13.0` outbox publication stopped before npm; `0.13.1` restores the complete package set without changing APIs, runtime behavior or shipped SQL.

## [0.13.0]

- Publishable on the npm `latest` dist-tag as `0.13.0`, from tag
  `openlup-outbox-v0.13.0`.

- Introduce the experimental transactional outbox rail with bare dispatch, registry composition, typed-payload validation and lease-bound dispatch/prune schedules.
- Ship the default PostgreSQL store and fresh-install schema; terminal compaction preserves dedupe identities and leaves uncertain discard ages untouched.

Migration: before, an application owned its copied dispatch engine. After, compose the package and keep application-owned drivers, handlers, recovery and producer transactions; apply the shipped baseline only to a fresh database through your migration chain, then admit the exact candidate before effects. Upgrade the whole package set when released.
