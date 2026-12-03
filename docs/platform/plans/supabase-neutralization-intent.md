# Intent: run the managed SQL contract on plain managed PostgreSQL

Status: decided. The owner accepted O1 to O3 on 2026-12-02 and O4 on
2026-12-03, and wave 1 landed on 2026-12-03. This intent replaces the earlier
rewrite route (direct SQL, own token issuer and account mapping). It grants no
release, provider or production authority. The
[execution plan](supabase-neutralization.md) records what landed. For current
behaviour, the
[reader guide page](../../../packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md)
is authoritative.
Audience: the maintainer deciding the programme, and agents planning it.

## Outcome

An adopter that runs on the managed Supabase service can move its store to a
plain managed PostgreSQL service and stop depending on any Supabase vendor
service, within the inputs the reader guide supports and with only the
differences the guide lists:

1. The database moves from PostgreSQL 17 to PostgreSQL 17: schema, roles, row
   policies, functions, data and the `auth` schema. The target may differ
   from the source only where the guide's restore steps allow it. Those
   differences include role attributes the target cannot grant, the
   `openlup_admin` schema with its bypass-role rows, and the bypass policies.
   Inputs outside the guide's "Supported inputs and limits" are refused.
2. Open-source PostgREST and Supabase Auth (GoTrue), both MIT and pinned to the
   versions the source runs, serve `/rest/v1` and `/auth/v1` behind the
   adopter's own load balancer. The application keeps `supabase-js`, its SQL,
   RPCs, row policies, accounts and sign-in methods.
3. Objects are stored and served through the platform blob port on an
   S3-compatible service, including private reads and direct browser uploads.
4. No database call depends on an HTTP extension, vault or another extension the
   target does not offer.

The first target is Cloud SQL for PostgreSQL with Cloud Storage through its
S3-compatible XML API. No package contains code for either. Cloud SQL's role
semantics need one pinned replay adaptation in the CI runner, behind
`--provider-profile cloudsql` (openlup/openlup#1451). Both services are
described in one reader page section and one synthetic receipt.

## Why this route

The managed contract is PostgreSQL plus two open-source servers. Moving those
servers with the data keeps every caller, policy and account exactly as it is,
which is the only route that can meet zero regression for a live store in weeks.
Rewriting data access to direct SQL, issuing tokens and mapping accounts would
change most caller-visible behaviour at once; it stays available later, per
domain, only on a measured trigger.

## What OpenLup builds

Three generic pull requests (the first row is split into replay and restore)
and one small documentation PR that records the owner-run receipt:

| Item | What | Proof |
| --- | --- | --- |
| Restricted replay, restore and real-services lane | Role bootstrap for a non-superuser administrator with `CREATEROLE`; the grants the hosted service adds after Auth; the bypass-policy function with its check mode, as SQL blocks in a reader page; a CI lane with stock PostgreSQL, pinned PostgREST and Auth, real Auth migrations, a replay leg and a dump-restore leg, REST and auth smoke tests, and a supplied-database mode | Both legs run without superuser rights for the administrator, the zero-row witness differs before and matches after the bypass step, the assertion refuses planted gaps; images are mirrored and pinned by digest |
| Blob private operations | Optional `read`, signed read URL and signed upload URL on the blob port; S3, Supabase and filesystem (`read` only) adapters; conformance | Authorized, expired, tampered and wrong-type cases against a local S3 server in CI; an opt-in checksum setting for services that reject the SDK's default checksums |
| Receipt | An owner-run synthetic run of the lane's supplied-database mode and the blob test on the first target | A receipt naming service, major, edition and artifact versions |

The SQL ships as fenced blocks in one operate page of the reader guide, which
`@openlup/core` already packs, and the lane executes exactly those bytes. No
new package, subpath, runtime code or publication-gate change. The lane is runtime evidence
that the managed contract runs outside the vendor. It does not replace the
pgTAP lane, whose [environment file](neutral-postgres-pgtap-intent.md) stays
test infrastructure.

## Row security without BYPASSRLS

On the managed service, `service_role` and the database owner role hold
`BYPASSRLS`. On PostgreSQL 17 only a superuser or a holder of the attribute can
grant it, and a managed target's administrator is neither, so the default is
one permissive `FOR ALL ... USING (true) WITH CHECK (true)` policy per
row-secured table for each role that holds `BYPASSRLS` on the source (source
superusers included, as they are ordinary roles on the target), in the
`public` and `auth` schemas. The function and its check cover only those two
schemas, so a row-secured table in another adopter schema needs the adopter's
own policies. The roles are listed in a table
that travels with the data (a database setting would not survive a dump), and
an installed function creates the policies as the administrator, who is
granted the roles that own row-secured tables. On the managed source the table stays empty and the
function does nothing. A migration that enables row security calls it in the
same file, so no live gap opens; its check mode refuses a gap and runs after
every migration, every Auth image bump and as a deploy gate. Experiment E1 checks the grant once on the receipt
instance. No event trigger: it needs privileges a restricted administrator may
lack, and every schema change already passes the migration step.

Policies are inherited by member roles; `BYPASSRLS` never was. The assertion
therefore also refuses any unlisted, non-superuser role that reaches a bypass
role through inheritance (`pg_has_role` with `USAGE`), so no member silently gains full read and write.

The owner role matters too. Owners bypass row security only without `FORCE`,
and owner-run `SECURITY DEFINER` functions that read forced tables, or tables
owned by another role such as the auth administrator, would otherwise return
zero rows silently. The managed baseline has such a forced table, which the
lane uses as its witness. The policies are equal in meaning only while no
`RESTRICTIVE` policy reaches a bypass role; the assertion refuses one, and the
move compares row counts per bypass role on both sides.

## Relation to existing programmes

- **M14, operations and store portability.** Shipped for its bounded outcomes.
  This programme reuses its recipe runner, receipt format and restricted
  bootstrap lessons; it does not reopen M14 or edit its records.
- **Managed pgTAP on plain PostgreSQL.** Landed. Its environment file keeps its
  superuser shortcut and its test-only status.
- **Hostability round (planned).** Keeps Neon, Amazon RDS, PaaS and the neutral
  store's hosted composition. It may reuse the real-services lane later.
- **Legacy `db/bootstrap/vanilla-pg` prelude.** Untouched here; the plan lists
  its removal as a follow-up once the restricted replay lands.

## Ownership split

| | OpenLup | Adopter (private plan, later sessions) |
| --- | --- | --- |
| Code | Generic SQL assets, blob operations, CI lane, reader page | Storage switch, browser session storage key pin, connection settings for direct database tools, CI migration target |
| Proof | Synthetic replay, conformance, one synthetic receipt | Read-only readbacks, timed rehearsals, catalogue and row parity, existing end-to-end and database tests on both backends |
| Moves | None | Every switch, the cutover, rollback, production |

OpenLup's proof ends at released artifacts and a synthetic receipt. It claims
nothing about an adopter's data, jobs, traffic or latency.

## Zero regression for the live adopter

An adopter's switch should be gated by: versions and settings read back from
the source and pinned; a catalogue diff (policies, effective grants and
default ACLs, functions, triggers, extensions, role attributes, memberships
and settings, database settings, row-security flags, sequences) that is empty
or explicitly allowlisted; row counts and hashes on money, subscription and
identity tables; existing tests against both backends; a latency budget; and
timed rehearsals. Sessions survive when refresh tokens move with the data and
access tokens are short-lived across the switch, because a new issuer and
signing key reject old access tokens. Scheduled work and webhooks are drained
before writes freeze. Subscriptions are never paused or stopped: a window may
delay due work, and the due list before the freeze is processed exactly once
after it. The first adopter's parameters are in its private plan. The subscription invariant in
[AGENTS.md](../../../AGENTS.md) holds throughout.

## Non-goals

Switching any production system; vendor code or a vendor-named adapter in a
package; a new package; moving application hosting; moving to the native
portable schema; removing the Supabase adapters; direct SQL rewrites; an own
token issuer, generic OIDC or account mapping; a connection pooler; a new
scheduler; a storage API server; an event trigger; AlloyDB; a Neon experiment;
a supported installation claim or a change to the
[install support policy](../../../.github/INSTALL_SUPPORT_POLICY.md).

## Owner decisions

| ID | Question | Recommendation | Strongest objection and answer |
| --- | --- | --- | --- |
| O1 | What "independent" means | No Supabase vendor service. Self-run PostgREST and Supabase Auth are acceptable. This reinterprets the original brief, which said "without Supabase Auth and PostgREST" | Objection: the store stays bound to Supabase-shaped software, its `auth` schema and its client, and now operates two servers itself. Answer: both are MIT, pinned and replaceable per domain later; independence from the vendor is what the business needs, and the rewrite route cannot meet zero regression. The adopter patches and upgrades both servers itself, as it does its other dependencies |
| O2 | Rollback posture the reader page recommends | Rollback is safe until writes resume on the target; after that, forward-only. The cutover method (window or replication) follows a measured dump time | Objection: forward-only is a one-way door. Answer: drain, smoke tests before writes resume, and the source kept read-only for audit |
| O3 | Sessions | Accept at most one re-login if refresh tokens do not survive | Rehearsal measures it; refresh tokens move with the data |
| O4 | OpenLup cloud spend | One disposable instance and one bucket for the receipt, deleted the same week | Costs and credentials stay owner actions |

The first adopter's own decisions (window, retention, production sizing,
production readbacks and rehearsals) are in its private plan.

## Risks

- **Row security.** A missed bypass policy returns zero rows silently; the
  assertion and per-role row counts are the guard.
- **Target privileges.** The auth-migration experiment can change the
  bootstrap; a falsifier goes to the owner before any adopter work.
- **Sessions.** A changed browser storage key, issuer or signing key logs users
  out or rejects their requests until the next refresh.
- **Exposure.** A bypass policy reaches every inheriting role; the assertion
  refuses such members.
- **Subscriptions.** A window delays renewal and dunning work; exactly-once
  processing after it is proven, never assumed.
- **Rollback.** After unfreeze, going back may not be possible.

## Budget and measurement

At most 2 PRs in flight; estimate 4 PRs; stop and report at 6 landed PRs or a PR
above 150% of its estimate. Progress is measured by exit proofs met, PRs against
estimate, review rounds per PR, falsifiers hit and the decision taken; adopter
switches are recorded privately by the adopter.
