# Intent: run a store on plain managed PostgreSQL

Status: proposed intent, 2026-12-02. Awaiting the owner's decisions. It grants no
implementation, merge, release, provider or production authority.
Audience: the maintainer deciding the programme, and agents planning it.

## Outcome

An adopter that runs on Supabase today can run the same store on a plain managed
PostgreSQL service, without Supabase Auth, PostgREST, Supabase Storage or
`pg_net`:

1. Objects, including private ones, are stored and read through the blob port on
   an S3-compatible service.
2. Scheduled and database-originated work is triggered by the application
   scheduler and outbox, with no HTTP call made from the database.
3. Server data access uses a direct PostgreSQL connection behind the existing
   ports. The browser calls the application, not the database.
4. Customers and operators sign in through the platform's identity ports, and
   every account keeps its identity and its data.
5. The database moves as a PostgreSQL to PostgreSQL migration.

The first target service is Cloud SQL for PostgreSQL; AlloyDB is a later
candidate. The platform does not know either: a cloud vendor appears only in a
recipe covering provisioning, TLS, pooling and backup.

The platform delivers each capability as an experimental release candidate in
its existing packages. Each adopter switch is separate and names its last safe
rollback point. Subscriptions are never paused, frozen or interrupted.

## Why

An adopter may need to host its data where Supabase does not run. A managed
installation that depends on one vendor's authentication, HTTP data gateway,
object store and database extension leaves no way to move.

## Current state

Read from this repository on 2026-12-02 at `665ec1fb9`. Many mechanisms exist;
the gaps are specific.

| Step | Exists | Missing |
| --- | --- | --- |
| Storage | Blob port with S3, filesystem and managed bindings, and an S3 adapter suite | Private or signed reads on the blob port, a portable private-label lifecycle, evidence against a GCS S3-compatible endpoint |
| Scheduling | Node and HTTP scheduler, job lease, job ledger, outbox | Per-job binding parity. Neither platform migration chain schedules a job or calls HTTP |
| Data access | A direct PostgreSQL gateway whose client offers `.from()` and `.rpc()`, and native stores for the main commerce domains | The client covers only its current consumers' operations, with no embedded selects or negated filters. It runs a callback in one transaction, where each PostgREST call commits alone. Several managed projections have no direct binding |
| Identity | Native email links and one-time codes with server sessions, an opt-in OIDC token verifier, `auth.uid()` from transaction claims | Social sign-in, identity linking and password sign-in on the direct path; managed directory operations and the send-email hook. Managed and native account stores link accounts through different columns |
| Database | The managed SQL contract replays on stock PostgreSQL 17 through a test-only environment file; native installation and bounded transfer | No runtime environment for the managed SQL contract outside Supabase. The test file uses superuser authority that a managed service does not give |

This document carries no adopter inventory. An adopter keeps its call-site
census, versions, accounts and deployment posture in its own private records.
What matters for the decision: data access is by far the largest part of the
work, and most of it is adopter code.

## Relation to existing programmes

- **M14, operations and store portability.** The roadmap records it as shipped in
  0.33.0 for its bounded outcomes. Its transfer evidence covers a bounded
  managed-to-native projection, refuses some data and blocks carried renewals. It
  does not supply this migration. This programme reuses its witnesses and
  recovery patterns, and needs its own rehearsal from the managed schema to the
  same schema. It does not reopen M14 or edit its records.
- **Managed pgTAP on plain PostgreSQL.** Landed. Its
  [intent](neutral-postgres-pgtap-intent.md) states that the environment file is
  test infrastructure and no runtime path. That file stays what it is. A runtime
  path would be a separate reviewed artifact under restricted privileges (D2),
  and its privileged test lane is not evidence for it.
- **Hostability round (planned).** It keeps Neon, Amazon RDS, PaaS and hosted
  composition of the neutral store. This programme owns only the receipt for its
  own target.

## Ownership split

| | OpenLup (this programme) | Adopter (its own later work) |
| --- | --- | --- |
| Code | Generic ports, direct PostgreSQL and S3 adapters, scheduler and identity composition, runtime bootstrap | Thin swaps to released adapters; its own tables, queries and provider code |
| Proof | Synthetic conformance and managed-to-direct parity on stock PostgreSQL and a local S3 server; one synthetic receipt on the target service | Characterization pins, comparisons and staging evidence with its data |
| Moves | None | Each switch, account migration, database move, rollback, production |

OpenLup's proof ends at a verified release candidate, passing conformance and the
synthetic receipt. It claims nothing about an adopter's data, jobs or traffic.
Publication needs its own authority.

Reused adopter code follows
[contribute then refactor](../../../CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor):
characterize privately, land the neutralized logic unchanged with its witness,
refactor separately, and try candidate packages before publication.

## Capability order

Each capability starts by pinning current behaviour in tests and listing the
expectations that may change. A change outside that list stops the work. Writes
are never sent to two systems. Each has a synthetic platform exit; the adopter's
cutover is a separate gate that never blocks the platform's next capability.

### 0. Target admission gate

Runs in the first wave, before D2 is final or data access expands.

- **Entry:** one target service and PostgreSQL major chosen (D9).
- **Exit:** using only privileges the service documents, the unchanged managed
  chain replays, and these are proven: required extensions, installer and runtime
  `SET ROLE` rights, the service role bypassing row security, actor row policies,
  function ownership and effective default grants.
- **Falsifier:** any requirement is unavailable. The owner then chooses a
  reviewed privilege redesign, another target or a narrower programme.

Whether a non-superuser administrator there can create a role that bypasses row
security is **unverified**.

### 1. Storage

- **Entry:** private-object access behaviour pinned.
- **Exit:** application-authorized reads by default, signed URLs only where
  pinned behaviour needs them; against a local server and the target's
  S3-compatible endpoint, bytes, required metadata and effective access match for
  authorized, unauthorized and expired requests, and delete is proven.
- **Falsifiers:** a private object is readable without authorization; the
  endpoint fails an operation the port needs. A vendor-specific adapter is then a
  new owner decision.

### 2. Scheduling

- **Entry:** every scheduled job and database-originated call classified as
  application-triggered, SQL-only or retired.
- **Exit:** driver admission, a session-affine cluster lock, replay of
  interrupted duties inside their existing windows, and refusal when an old
  executor resumes just before an external effect. No `pg_net` call remains.
- **Falsifiers:** a duty runs twice concurrently, is lost across a deploy or has
  no trigger; a renewal, retry or delivery-alignment obligation runs later
  because of the switch.

### 3. Data access

- **Entry:** one managed-schema slice proven across an actor read, a complex
  projection and a multi-step write that fails midway. Actor slices also need
  capability 4's groundwork.
- **Exit per domain:** the same functions, tables and row policies; managed and
  direct paths match in caller-visible results, refusals, effects, failure
  atomicity and replay; the domain can switch back.
- **Falsifiers:** a row visible on one path and not the other; a partial write or
  replay that behaves differently; a call that needs the domain redesigned; pool
  exhaustion under the host's concurrency.

### 4. Identity

Two stages. The groundwork starts alongside capability 3; the issuer switch
follows data access.

- **Groundwork exit:** claims needed for policy parity pinned from verified
  current-issuer tokens; an owner for the retained identity tables, their foreign
  keys and directory changes; one sign-in and one account change proven on the
  managed schema.
- **Switch exit:** each verified issuer and subject pair maps, collision-checked,
  to the existing account identifier; row access per actor is unchanged; every
  account has a sign-in or recovery route.
- **Falsifiers:** an account resolves to another identity or none; an actor sees
  more rows; accounts are linked on email alone; a sign-in method or account is
  lost without an approved decision.

### 5. Database move

- **Entry:** capabilities 0 to 4 meet their platform exits.
- **Platform exit:** a synthetic rehearsal from managed schema to managed schema
  on the target: one writer at a time, catch-up of inserts, updates and deletes,
  and reconciled rows, identity references, sequences, grants, pending duties and
  replay state.
- **Rollback:** rehearsed before the target accepts writes. After that, recovery
  is forward, unless reverse catch-up and external-effect reconciliation have
  been proven.
- **Adopter entry, separately:** all switches done, the application runs where it
  reaches the target with acceptable latency and pooling, and a rehearsed plan.
- **Falsifiers:** a renewal is missed or charged twice; a replacement is marked
  delivered without arriving; a cycle moves earlier or deliveries stack.

## Non-goals

- Switching any production system.
- Cloud-vendor code, a vendor-named domain adapter or a new package.
- Moving an application's hosting, for example from Vercel to Cloud Run.
- Moving an adopter from the managed schema to the native portable schema.
- Removing or deprecating the Supabase adapters.
- A supported-installation claim or a change to the
  [install support policy](../../../.github/INSTALL_SUPPORT_POLICY.md).
- Redesigning domain behaviour while changing its transport.

## Owner decisions

| ID | Question | Recommendation | Main alternative and its cost |
| --- | --- | --- | --- |
| D1 | Shape | A separate programme that reuses M14 evidence and leaves the hostability round its targets | Folding it into M14 or hostability mixes hosted qualification with removing four managed dependencies |
| D2 | Which schema moves | Keep the managed schema and row policies, with a runtime bootstrap under restricted privileges, final only after gate 0 | The native schema means a data-model migration over live subscriptions, payments and invoices |
| D3 | Replacing PostgREST | Direct PostgreSQL behind the existing domain ports. Reuse the gateway client where an adapter's exact operations fit; otherwise write parameterized SQL | Self-hosted PostgREST is the cheapest swap but keeps the dependency, plus a server and token issuer to operate |
| D4 | Identity target | The platform's own session issuer for email codes and links, plus one generic OIDC sign-in for social providers, which is new work. The OIDC port keeps an external provider possible | An Identity Platform recipe, alone or beside the issuer: less sign-in code, a second system holding accounts and more to prove |
| D5 | Replacing `pg_net` | Application scheduler and outbox. An external timer calling a guarded route is a host recipe. `pg_cron` stays only for approved SQL-only jobs proven on the target | A database HTTP extension is not a portable option |
| D6 | Account migration | Keep account identifiers through an explicit mapping per issuer and subject. Sessions end once. No password hashes are imported; password users move to email code or social sign-in. Before the switch, approve a route for every password-only, MFA, locked or unrecoverable account | Importing hashes keeps passwords and adds password storage and recovery to the direct path |
| D7 | Certification at the end | Experimental. Restricted-runtime conformance on stock PostgreSQL 17 in the required `test` aggregate, plus one synthetic receipt naming service, major, storage endpoint and artifact versions | CI only leaves the target's limits unproven; supported status is a lasting commitment |
| D8 | Limits and priority | At most 2 PRs in flight. Planning guess 18 to 28 OpenLup PRs, unmeasured. The plan records an estimate and proof list per capability; stop for review after 14 landed PRs or a forecast above 150% of a capability's estimate. Earlier programmes keep priority for merge slots and migration numbers | No limit risks an open-ended programme; higher priority stalls current programmes |
| D9 | Target and access | Cloud SQL for PostgreSQL 17, with a disposable synthetic instance and storage bucket for gate 0, storage and the final receipt, provided or authorized by the owner | Deciding without the instance postpones the largest unknown to the end |

D6 changes what users experience, so it needs explicit approval. D9 involves cost
and credentials, which acceptance of this intent alone does not grant.

## Risks

- **Subscriptions.** A trigger, transport or database change can delay or
  duplicate a renewal or charge. One executor at a time, no pause of any
  obligation, and the alignment rules in [AGENTS.md](../../../AGENTS.md) hold.
- **Identity.** A wrong mapping exposes one customer's data to another and cannot
  be fully undone.
- **Transaction semantics.** A direct transaction changes what survives a
  failure. A transport swap that looks identical can still differ.
- **Target privileges.** Gate 0 can change D2.
- **Rollback.** After the database move accepts writes, going back may not be
  possible.
- **Pinned expectations.** An earlier neutrality effort stalled on tests pinned
  to old behaviour. The allowed-change list addresses this.
- **Size and process cost.** Most data-access work is the adopter's, and several
  programmes share review, CI and merge capacity.

## Budget and measurement

D8 sets the limits. Progress is measured by:

- capabilities that met their platform exits, against the proof list the plan
  records, never by PR count alone;
- PRs landed against each estimate, review rounds per PR and agent tokens per
  merged PR, using the existing delivery measurement;
- falsifiers hit, with the decision that followed;
- adopter switches, recorded separately by the adopter.

The first wave is small and proves the mechanisms: gate 0 and private object
access through the blob port.
