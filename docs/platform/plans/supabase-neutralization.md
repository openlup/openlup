# Run the managed SQL contract on plain managed PostgreSQL

Status: wave 1 landed on 2026-12-03, and the Cloud SQL receipt passed. C2
(release) and C3 (adopter hand-over) are pending with the owner. This plan
grants no release, provider or production authority.
Audience: the coordinator, writer and reviewer agents, and the maintainer.

The sections from "Task record" to "Budget and stop rules" are the design
approved on 2026-12-02, kept as dated history. Notes marked *Landed* record
where the merged work differs. For current behaviour, the
[reader guide page](../../../packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md)
is authoritative.

## Outcome

Five generic PRs landed:

- PR-1a (openlup/openlup#1447): replay without superuser.
- PR-1b (openlup/openlup#1449): a supplied disposable database.
- PR-1c (openlup/openlup#1450): dump restore with dump-diff parity.
- PR-1d (openlup/openlup#1451): a pinned Cloud SQL replay profile.
- PR-2 (openlup/openlup#1448): private blob operations.

Together they let a managed-Supabase adopter replay or restore its SQL contract
on stock PostgreSQL 17 with a restricted administrator, serve it through pinned
PostgREST and Auth, and keep private objects on S3-compatible storage. The
Cloud SQL receipt is recorded under [Progress](#progress). No adopter system
changed.

## Task record

- **Scope.** PR-1a SQL blocks, replay leg and lane; PR-1b restore leg,
  supplied database and the rest of the page; PR-2 blob private operations;
  PR-3 receipt record.
- **Exclusions.** `supabase/migrations`, `supabase/tests`, the pgTAP lane and
  its [environment file](../../../tests/postgres/managed-compat/supabase.sql),
  the vanilla prelude, required check names, vendor code, a new package or
  subpath, an event trigger, a pooler, a storage API server, an own token
  issuer, Neon, AlloyDB, the hostability round, any adopter system.
- **Authority.** Intent accepted plus a delivery grant per wave. Release, cloud
  spend and the receipt run are owner actions.
- **Writers and reviewers.** One writer agent per PR-1a, PR-1b and PR-2 from
  the brief below; counted reviews from fresh independent contexts under
  [Deliver a change](../../../CONTRIBUTING.md#deliver-a-change), never the
  writer's. The coordinator accepts, and writes PR-3 from the owner's run.

## Verified starting points

- The managed chain is `supabase/migrations`. It needs `pg_trgm` in `public`
  (`public.gin_trgm_ops`) and no `pgcrypto`, `uuid-ossp`, `pg_cron`
  call, HTTP extension or vault; it declares no `RESTRICTIVE` policy. The
  baseline forces row security on `notification_recipients`, which the
  `SECURITY DEFINER` function `communication_evaluate_email_policy` reads.
- Auth migrations create `auth.uid()`, `role()`, `email()` and `jwt()`, enable
  row security on the `auth` tables and grant `SELECT` on them to `postgres`
  (upstream `20240612123726_enable_rls_update_grants`). They do not create
  schema `auth` or grant `USAGE` on it; the host does. The chain also needs
  `REFERENCES` and `TRIGGER` on `auth.users`.
- `20261030122000_channel_purchased_source.sql` creates
  `openlup_channel_purchase_writer`, refuses any membership in it except the
  installer's admin-only grant (lines 18-31), and makes it own functions
  through a temporary grant it revokes (lines 1318-1337).
- `pg_dump` sets `row_security` off and fails on a table the dumping role
  cannot read in full; only a superuser or `BYPASSRLS` holder dumps every
  row-secured table that way.
- `@openlup/core` packs only Markdown and four skeleton files under
  `docs/guide` (`core-package-consumer-audit.ts`, `isGuidePage`), and
  `packages/platform/sql` holds manifest-pinned migrations, so SQL ships as
  fenced blocks in a guide page: no gate edit.
- `BlobStoragePort` (`packages/core/src/platform-runtime/ports.ts`, `@beta` in
  a stable subpath) and the exported `S3ObjectClient` and
  `SupabaseStorageClient` (`packages/platform/api/blob.api.md`, stable) are
  implemented by consumers, so new members must be optional. `bindBlobPort`
  binds S3 only with `BLOB_S3_BUCKET` and `BLOB_S3_BASE_URL`.
- Images are pinned in `config/ci-images.json` and pulled from the mirror with
  registry login; a supplied empty database has a precedent in #1438.

## Experiments

| ID | Question | Method | Falsifier and effect |
| --- | --- | --- | --- |
| E1 | Can the target's administrator grant `BYPASSRLS`? Expected no | One `ALTER ROLE ... BYPASSRLS` on the receipt instance | It works: the page names it as an option; the policies stay the default |
| E2 | Do the pinned Auth migrations run as the Auth login without superuser? | PR-1a replay leg | A statement needs superuser: record it, stop, owner decides |
| E4 | Does Cloud Storage's XML API accept SigV4 presigned GET and PUT with HMAC keys? | Owner run on a synthetic bucket, with and without `BLOB_S3_CHECKSUMS` | Refused: no release may claim Cloud Storage until fixed |

E3 (image tags for hosted versions) belongs to the adopter's private plan.

## Waves

At most two PRs in flight; check open PRs for overlap on the workflow, image
pins, publication catalogue and navigation before each PR and its review.

### Wave 1: PR-1a and PR-2 in parallel, then PR-1b

**PR-1a: SQL blocks, replay leg and lane.** Estimate 550 changed lines. Risk:
authorization, SQL and CI control. Review floor two; specification challenged
before implementation.

New page: run-managed-sql-on-plain-postgresql.md in the reader guide's how-to/operate directory (packages/core/docs/guide).
Each SQL block is a fenced `sql` block preceded by `<!-- openlup-sql: <name> -->`;
the runner executes exactly those bytes.

- `host-provided`, run as the bootstrap superuser: `pg_trgm` in `public`; the
  administrator `postgres` with `LOGIN CREATEROLE CREATEDB`, without
  `SUPERUSER`, `REPLICATION` or `BYPASSRLS`.
- `bootstrap-roles`, run by the administrator. Only attributes and settings a
  non-superuser can set: `anon`, `authenticated`, `service_role` (`NOLOGIN`);
  `authenticator` (`LOGIN NOINHERIT`); the Auth login (`LOGIN NOINHERIT`,
  `search_path = auth`, `CREATE` on the database); the `statement_timeout`,
  `lock_timeout` and `search_path` settings the shim records for these roles.
  Schema `auth` owned by the Auth login, `USAGE` to `anon`, `authenticated`,
  `service_role` and `postgres`. Memberships: `anon`, `authenticated`,
  `service_role`, `authenticator` and the Auth login to `postgres`
  `WITH INHERIT TRUE, SET TRUE`; the first three to `authenticator`
  `WITH INHERIT FALSE, SET TRUE`. No `log_statement`, no predefined-role
  grants, no parameter grants, and no role a migration creates itself
  (`openlup_channel_purchase_writer`). Idempotent.
- `auth-host-grants`, run by the Auth login after `migrate`: `REFERENCES` and
  `TRIGGER` on `auth.users` to `postgres`, and the shim's remaining grants on
  `auth.users` and `auth.identities` that `migrate` did not create.
- `bypass-policies`: schema `openlup_admin` (not exposed),
  `openlup_admin.bypass_role(role regrole primary key)`, restored with the data,
  and `openlup_admin.apply_bypass_policies(fix boolean default false)`,
  `EXECUTE` revoked from `PUBLIC`, run by the administrator. Check mode raises
  `bypass_roles_empty` on an empty table, otherwise one exception naming each
  row-secured table in the exposed schemas and `auth` without
  `openlup_bypass_<role>` for each listed role; each `RESTRICTIVE` policy whose
  roles include `PUBLIC` or a role a listed role reaches by
  `pg_has_role(listed, r, 'USAGE')`; and each non-superuser, unlisted role
  `m` with `pg_has_role(m, listed, 'USAGE')`. Fix mode returns without change on
  an empty table (the managed source), otherwise creates the missing
  `FOR ALL TO <role> USING (true) WITH CHECK (true)` policies, then checks. It
  never drops a policy. The table lists `service_role` and `postgres`.
- Sections "Replay without superuser" and "Keep bypass policies current": a
  migration that enables row security calls fix mode in the same file; check
  mode runs after every migration and Auth image bump and as a deploy gate;
  then `NOTIFY pgrst, 'reload schema'`.

A new runner named public-ci-managed-services (an .mjs file in the scripts
directory) with a unit test beside it (block extraction is byte-exact
and every named block exists), on the stock PostgreSQL 17 image the pgTAP lane
pins. Replay leg: `host-provided`; assert the administrator has `rolsuper`,
`rolreplication` and `rolbypassrls` false; then as the administrator or the
Auth login: `bootstrap-roles`, Auth `migrate`, `auth-host-grants`, the chain in
file order, `bypass-policies`. Witnesses:

- Fix mode on an empty table changes no catalogue row; check mode raises
  `bypass_roles_empty`.
- As bootstrap superuser insert two rows into `notification_recipients`;
  before fix mode the `service_role` count and
  `communication_evaluate_email_policy` called as the owner differ from the
  superuser view; after it both match. Check mode refuses a planted gap, a
  planted restrictive policy and a planted two-hop inheriting role.
- PostgREST and Auth (lane-only HS256 secret): Auth health shows the pin; a
  confirmed user's password and refresh grants; REST as `anon` and that user
  honours a public and an owner-only read; a new table appears only after reload.

CI: `config/ci-images.json` entries for the latest released PostgREST v14
patch and Supabase Auth tag at writing time, each with tag, digest and sources;
a non-required raw job `managed-services` in `published-tree-ci.yml` modelled
on `pgtap` (registry login, no package cache) with a scope-gate output for the
chain, the page, the runner and the pins. Updates in the same PR: publication
catalogue entries for the page, runner and test; regenerated guide navigation
per [documentation maintenance](../DOCUMENTATION.md); the raw-checks section of
`docs/platform/contributing/ci-checks.md`.

Exit: green three times; first main run pulls from the mirror. Falsifiers:
E2; a chain statement needing superuser; a read differing from the pgTAP shim.

**PR-1b: restore leg, supplied database, parity checklist.** After PR-1a.
Estimate 600 lines; same risk and floor.

- Restore leg. Source: the bootstrap superuser runs the PR-1a blocks with
  `BYPASSRLS` on `service_role` and `postgres` as hosted, Auth `migrate`, the
  Auth grants and the chain. Dump with `pg_dump -Fc` as that superuser.
  Target, as the administrator: `host-provided` (superuser) then
  `bootstrap-roles`; create every other role that owns a dumped object with its
  source attributes; for a role a migration guards, grant the administrator
  `SET TRUE, INHERIT FALSE` only for the restore and revoke it after, as the
  migration does; `pg_restore --exit-on-error --no-publications
  --no-subscriptions` with owners and ACLs kept, `supabase_migrations`
  included; `auth-host-grants`; fill `bypass_role`; fix mode; reload. Witnesses:
  the migration's role-safety block (lines 18-31) passes on the restored
  database; catalogue (policies, ACLs, owners, memberships) and row counts
  equal the source; the PR-1a witnesses pass.
- Page section "Restore a managed dump": dump as a superuser or `BYPASSRLS`
  role; exclude platform event triggers and the schemas of extensions the
  target lacks; list owners of the remaining objects with a given query and
  create them as ordinary roles or exclude their schema, never with superuser;
  the restore order above. Logical dumps taken later on the target as the
  administrator need `--enable-row-security` and rely on the bypass policies.
  *Landed differently in PR-1c:* the restore refuses a source with any event
  trigger, or with an extension other than `plpgsql` and `pg_trgm`, before
  any target write. It does not exclude them. See the guide's "Supported
  inputs and limits".
- `--database-url <url>` (the administrator's): before any other statement,
  refuse any `pg_class` relation of kind `r`, `p`, `v`, `m` or `S` outside
  `pg_catalog`, `information_schema` and `pg_toast`; skip `host-provided`;
  create `pg_trgm` in `public`; assert the three attributes false; run the
  replay leg with PostgREST and Auth as local containers. *Landed broader in
  PR-1b:* the database must come from a fresh instance. Any user object in
  the catalogues is refused, including a lone collation. The guide lists the
  full refusal conditions.
- "Parity checklist": `apikey` enforcement, CORS, PostgREST `max_rows`,
  search path, pool, schemas, path prefixes, Auth external URL, rate limits
  incl. OTP, redirects, site URL, send-email hook, SMTP, issuer, signing keys,
  token rotation, MFA secrets, session storage key, schema reload, connection
  budget, backups, logs, alerts, dashboard workflows, CI tied to a project
  reference. "First target: Cloud SQL and Cloud Storage": edition, major,
  administrator attributes, connector, XML endpoint, HMAC keys,
  `BLOB_S3_CHECKSUMS`, bucket CORS. No support claim.

Exit: both legs green three times; emptiness refusal witnessed. Falsifier: a
restore statement that needs superuser.

**PR-2: blob private operations.** Estimate 550 lines. Risk: security, a public
port and CI. Review floor two; specification challenged first.

- `ports.ts`: optional `read?(key): Promise<Uint8Array | null>` (null when
  absent), `signedReadUrl?(key, { expiresInSeconds }): Promise<string>` and
  `signedUploadUrl?(key, { expiresInSeconds, contentType }): Promise<{ url:
  string; method: "PUT"; headers: Record<string, string> }>`. Expiry outside 1
  to 604800 seconds refuses with `blob_signed_url_expiry_invalid`. Update the
  API reports and a changes fragment.
- `S3ObjectClient` gains only optional members (`getObject`,
  `presignGetObject`, `presignPutObject`); `S3Sdk` only an optional
  `GetObjectCommand`. `createS3BlobStorage` declares each
  port operation only when its client member exists; the default client from
  `createS3ClientFromEnv` provides all, presigning through the optional peer
  `@aws-sdk/s3-request-presigner` with the existing missing-peer error shape.
  The signed upload signs `Content-Type`, which the returned headers carry.
  The same rule applies to `SupabaseStorageBucket` (`download`,
  `createSignedUrl` optional) for `read` and `signedReadUrl`. `filesystem.ts`:
  `read`. Vercel unchanged. *Landed differently in PR-2:* the Supabase adapter
  always declares `read` and `signedReadUrl`. Each one refuses at call time
  when its bucket lacks `download` or `createSignedUrl`, so the presence of a
  method is not proof that the operation is supported.
- `bindBlobPort`: S3 binds with `BLOB_S3_BUCKET` alone; without
  `BLOB_S3_BASE_URL`, `urlFor` and upload return the endpoint's path-style
  address, documented as not a public read grant. With it, behaviour is
  unchanged.
- Opt-in `BLOB_S3_CHECKSUMS=when_required` sets `requestChecksumCalculation`
  and `responseChecksumValidation` to `WHEN_REQUIRED` for client and
  presigner; unset keeps today's SDK default, because the default path must
  stay byte-identical for existing S3 users. *Landed in PR-2:* with the
  setting unset, direct calls keep the SDK defaults, but presigned PUT URLs
  always come from a client set to `WHEN_REQUIRED`. The setting therefore
  changes direct calls only. Declare it beside the other
  `BLOB_S3_*` settings (`config/environment-variables.json`,
  `packages/core/docs/guide/reference/configuration.md`) and evaluate it per
  [Add a setting](../../../CONTRIBUTING.md#add-a-setting).
- Tests: a shared-contract block per declared operation; a client without the
  new members declares none of them; offline
  S3 tests with a fixed clock for URL shape, expiry, signed headers and, with
  the setting on, no `x-amz-checksum-*` or `x-amz-sdk-checksum-algorithm` in a
  signed PUT URL; a real-server test against Versity (authorized GET and PUT
  succeed; expired, tampered and other-content-type requests refused).
- CI: Versity pinned; raw job `blob-s3`. Docs: platform README, self-host page.
  Out of scope: browser code, adopter call sites, Cloud Storage specifics.

Exit: blob tests unchanged and green; default and unset paths byte-identical;
`blob-s3` green three times; install proof green without the new peer.

### Wave 2: PR-3 receipt record

After PR-1b and PR-2, the owner runs `--database-url` on a disposable
instance, E1, and PR-2's real-server test on a synthetic bucket (E4). The
coordinator records service, major, edition, digests, versions and results
here, with no credentials or identifiers, and the deletion of both. E4 gates
any release note that claims Cloud Storage.

### Wave 3: follow-ups on a measured trigger

Make `managed-services` required after ten green main runs with mirror-only
pulls (C4); retire the vanilla prelude. Replacing Auth or direct SQL per domain
needs a measured adopter trigger and a new intent.

## Owner checkpoints

| ID | When | Decision |
| --- | --- | --- |
| C0 | Before wave 1 | O1 to O4 in the intent; delivery grant for wave 1 |
| C1 | When E2 or a PR-1a/1b falsifier hits | Route change, or stop |
| C2 | After wave 1 | Release of a minor with the page and blob operations, after the first adopter's adoption probe on candidate tarballs |
| C3 | Wave 2 | Spend and run for PR-3; accept the receipt |
| C4 | Wave 3 | Make the lane required |

## Order and gates

M14 and managed pgTAP stay untouched; on a collision with an earlier module
this programme adapts. Platform gates: no edit to the managed chain or its tests; existing blob
behaviour byte-identical on default and unset paths; the pgTAP lane unchanged;
new jobs non-required until C4; installs that do not select S3 need no new
peer. Adopter gates live in its private plan and include the subscription
invariant in [AGENTS.md](../../../AGENTS.md#architecture-rules).

## Budget and stop rules

Four PRs: PR-1a 550, PR-1b 600, PR-2 550, PR-3 80 changed lines. Stop and
report at six landed PRs, a PR above 150% of its estimate, or a second FAIL
round on any PR (then regroup per the delivery rules). Cloud spend: one
disposable instance and one bucket for PR-3, deleted the same week. A lane run
should stay under 15 minutes; above 20, simplify before adding cases.

## Progress

- [x] C0 decisions recorded (2026-12-02: O1 to O3 as recommended, wave-1
  delivery grant; O4 and PR-3 stay with the owner)
- [x] PR-1a landed; E2 recorded: openlup/openlup#1447, 2026-12-03. The chain
  and Auth migrations replay with no superuser, `REPLICATION` or `BYPASSRLS`.
  The run needs `pg_trgm` loaded once per session. 1,674 changed lines,
  3.0x the estimate, and 5 review rounds.
- [x] PR-1b landed, split in two: openlup/openlup#1449, 2026-12-03, runs the
  chain on a supplied disposable database. The dump restore moved to PR-1c,
  where parity is a diff of normalized dumps.
- [x] PR-1c landed: openlup/openlup#1450, 2026-12-03. Restores a managed dump,
  checking parity as a diff of normalized dumps plus structural catalogue
  checks. After round 7 the work was regrouped and the scope frozen: an input
  outside the recipe is refused loudly or listed under "Supported inputs and
  limits". 9 review rounds.
- [x] PR-1d landed: openlup/openlup#1451, 2026-12-03 (C1 option 1, owner
  2026-12-03: stay on Cloud SQL and adapt OpenLup). On Cloud SQL, `CREATE ROLE`
  gives the creator no `ADMIN` row, so `GRANTED BY postgres` fails with 42501.
  `--provider-profile cloudsql` replays one installer envelope without that
  clause, pinned by the SHA-256 of the source and the derived text.
- [x] PR-2 landed: openlup/openlup#1448, 2026-12-03. The Supabase adapter offers
  `read` and `signedReadUrl` only; its SDK cannot meet the upload expiry
  and content-type contract. 1,926 changed lines, 3.5x the estimate; 6 review
  rounds, regrouped after round 3
- [ ] C2 release
- [x] PR-3 receipt; E1, E4 recorded; resources deleted (2026-12-03, Cloud SQL
  for PostgreSQL 17.11 Enterprise, db-f1-micro, europe-central2). The run used
  main at 534ee5ce7 with `--provider-profile cloudsql`. PostgREST v14.18 and
  Supabase Auth v2.199.0 were pinned by digest in `config/ci-images.json` at
  that revision. The installer-envelope adaptation had source SHA-256
  `51b4606ff0ddf250…` and derived SHA-256 `aefe24d19a6121c2…`. In 84 s, all
  37 managed migrations replayed without superuser, and the bypass-policy,
  planted-defect, Auth and PostgREST witnesses passed. E1 is falsified: the Cloud SQL administrator
  can grant `BYPASSRLS`, which is an option there; the bypass policies stay
  the portable default. E4 passed: Cloud Storage's XML API with an HMAC key
  meets the blob S3 contract, including signed and expired URLs and refused
  tampering. All instances, the bucket, the key and the service account were
  deleted the same day.
- [ ] C3 accepted; private plan handed over
