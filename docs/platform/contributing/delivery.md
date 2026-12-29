# Contributor delivery procedures

Status: current contributor guidance for stable 1.x.
Audience and purpose: contributors writing specifications, preparing reviews and delivering changes within their authority.

Start with the [contribution guide](../../../CONTRIBUTING.md) for scope and the local workflow.

## Agent coordination harness

The repository ships a zero-dependency coordination harness under `scripts/harness/`
for multi-lane contributor and agent workflows:

- `npm run safe:run -- probe|exec ...`: pre-flight host probe (`git`, Node >= 22,
  `gh` auth, optional worktree cleanliness) and fail-closed command execution
  with exact exit-code propagation and optional remote branch/PR `headRefOid`
  readback verification.
- `npm run pr:open -- create|ready ...`: draft-by-default PR creation and
  readiness promotion that verifies a clean worktree, commit and PR-body DCO
  `Signed-off-by` trailers, affected preflight and remote `headRefOid` readback.
  After the pre-push run use `ready <pr> --require-receipt` for clean changes
  against main. It checks HEAD, tree, merge base and age (24 hours) and
  reports a mismatch without starting another run or promoting. Investigate
  before retrying. Without the flag, ready may run preflight on a cache miss.
  Only where receipts are unavailable (such as a stack) use `--skip-preflight
  --reason "<command, exact head, base and result>"` with verified exit 0
  on the same inputs, or to start the hosted run of a
  [host-limit proof](../../../CONTRIBUTING.md#deliver-a-change). Never override
  stale or mismatched evidence. Separate mandatory PostgreSQL and Core smoke
  proofs still apply.
- `npm run pr:watch -- [--repo owner/name] [--ack <pr>:<sha>] ...`: single-shot
  GitHub GraphQL PR and stale-inbox monitor (exit `0` clean, `2` alerts, `1`
  error) with SHA-scoped acknowledgements and local-worker self-exclusion.
  Override default state paths via `OPENLUP_STALL_ACK_FILE` and
  `OPENLUP_INBOX_DIR` (defaults under `.context/scratch/harness/`).
- `npm run lane:inbox -- post|poll|ack|status ...`: file-locked JSONL lane
  inbox for cross-lane handoffs, decisions, and alerts with idempotent
  acknowledgements and stale-lock recovery.

**Agent workflow**

- Run writing, tests and `prepare` as one background command. Run all review
  slots together in a second background command. Use one waiter per stage so
  the lead wakes once when the stage finishes. Stop and diagnose any local
  preflight over 10–15 minutes instead of raising timeouts or retrying blindly.
- Wake the lead only for a state change that needs attention, such as a push,
  a merge, a blocker or a decision.
- Keep one writer for a routine repair while context and progress hold. On
  lost context, recurring cause or redesign, pause and report the gap to the lead.
  Stop the prior writer before handing the approved repair to a fresh writer.
  Preserve local work, the review session and the supervisor's `authorSessionId`.
  Pass that ID explicitly when the worker's `CODEX_THREAD_ID` differs. A change
  of supervisor requires full review. Keep reviewers independent.
- Forward one-line verdicts and leave raw output in the originating session.

## Write a change specification

Write for a contributor who has the checkout and has never read the author’s
conversation. The contributor should be able to find the owning entry point,
name the behavior to change and preserve, and tell what would disprove success.
For a trivial fix, state the change and expected check in a few lines and append
the observed result after running it. Omit headings and empty fields, and include
applicable simplicity and DX decisions. A small diff that changes a supported
contract needs proof at that contract's boundary.

For equally safe and correct designs, prefer the shortest clear path from the
normal entry point to the owning rule and its test. Use searchable names and
extend the existing owner before adding indirection. Keep failure paths explicit.

Use one current specification per PR or independently verifiable delivery step.
The program plan owns the target and dependency order. The change specification
owns the approved behavior for this step. The PR task record carries the
acceptance criteria, actual authority and observed evidence. When the specification
lives separately, identify the criteria being delivered and link the exact
revision in a record accessible to the author and reviewer. In a public PR,
include the reviewable public contract and use shareable references. Keep private
source references in the authorized program record. Resolve amendments in the
affected behavior, refusal and acceptance sections before handoff. Update
the affected witness, including any fixture or expected result that the
decision changes. Keep superseded wording in the decision history with its
rationale. Author and reviewer should be able to use the same current criteria
without interpreting the amendment history.

For a handoff with unresolved prerequisites, put the step's current status,
approved specification revision and first safe action beside the conditions
for starting. Distinguish spec approval, readiness to start and authorization
to act. If a predecessor has to land, identify it by its repository change or
exact source revision and state what behavior or fixture the step consumes.
Use the landed reference to check the dependency once it is available. A
similar title or an earlier partial change cannot establish that it landed.
Keep an unresolved start condition visible until its evidence is recorded.

Choose detail by impact before coding. Reuse the task record and omit
inapplicable sections. No mode label or separate intent file is required for
planning.

- **Local edit with no contract change.** Use the short form above. No plan,
  matrix or caller list.
- **Behavior change.** Name the rule owner, affected consumers, acceptance
  cases and evidence. Search callers, tests and derived artifacts. Record
  material exceptions and compatibility decisions. Use a table only when
  variants, migrations or old formats need distinct treatment. Fix the
  failure class across affected entry points.
- **Multiple independently verifiable steps.** Keep dependencies, the next
  safe step, proof and one short retro per step in the same plan. A separate
  program intent is useful only for durable decisions across changes.
  For an intended user or operational effect, identify the observation,
  timing and decision after rollout.
- **Risk overrides size.** SQL, control paths and money require independent
  specification review before implementation. Preserve all applicable review
  floors, boundary proofs, refusal and replay checks, even for one line.

Use the following questions where relevant. Reuse existing answers.

1. **Outcome and scope.** Name the actor, normal entry point, observable result,
   exclusions and what remains unavailable after this change. Name the owning
   contract and the source revision or installed version used to check assumptions.
   Compare the requested result to the current behavior. An existing supported
   operation may already satisfy the request. If the requested behavior conflicts
   with the baseline or another owner’s contract, record the conflict before
   designing the change. For each blocking decision, name who decides, the
   question, and the affected criterion or step. State which material choices the
   author may make. For each dependency that gates work, name the owner, the
   contract revision, and the evidence of the state needed to start, verify or
   activate. In a multi-step change, record readiness for each independently
   verifiable step. Name its start condition and leave unsettled dependent
   contracts in draft with an owner and an unblock condition. Prove each
   capability where it first becomes usable, including in explicit composition
   if the shipped default stays dormant. Prove that default's refusal or
   absence of effects with inputs that would work in the enabled composition.
2. **Behavior and invariants.** Give the relevant starting state, accepted inputs,
   public result and side effects. Cover affected existing callers and data.
   Specify inputs at the boundaries that matter, including units, limits or
   precedence when they affect the result. For refusals give the trigger,
   public outcome, actionable recovery and effects that must be absent. For
   compatibility or replay, identify the prior state and request identity,
   which outcome is retained, and which effects may occur again.
   Cite exact public names or wire values where consumers rely on them.
   If an existing entry lacks a fact this change needs, name its supplier,
   how it binds to the existing input, and the outcome when it is absent or
   ambiguous. If the author may choose the binding, state its constraints.
   When two paths must agree, name the decisions, fields or effects being
   compared, the shared input and state, and any checks reserved for one path.
   If one result mixes retained values with current eligibility, identify
   which values come from each and name the checks that can change eligibility.
3. **Acceptance and evidence.** For each material criterion, name the scenario,
   normal entry point, expected observation and the witness capable of checking it.
   Give multiple criteria stable IDs when later work or evidence refers to them.
   Name the fixture, entry variant, command or procedure and where the witness
   ends. For a refusal, give the inputs that reach the intended check. A quote
   response supports a quote claim. An order claim needs an order outcome.
   For a risky behavior, state a contrasting case or a plausible wrong
   implementation that the witness must reject. Choose fixtures that distinguish
   the expected behavior from that alternative. When the outcome includes a
   remedy, check that following it addresses the same cause. Keep planned
   checks distinct from observed results. Record command, candidate, relevant
   profile and result for completed checks. Identify skipped and unexecuted
   cases that affect an acceptance claim.
4. **Footprint and tradeoffs.** Identify affected owners and material migration or
   generated artifact changes. For each new mechanism, record the current requirement
   or reachable failure and the smallest adequate alternative considered. A new
   process control needs a concrete failure that required CI and the change's
   own review would miss. Prefer removing the cause or reusing an existing seam
   or default. Preserve correctness, required compatibility and proof. For public
   APIs, starters or examples, reader docs, errors, CLI, configuration and
   settings, or extension points, record the change in concepts, steps and files
   for the adopter or their agent. Minimize that burden and keep internals
   private. Name the cause and fix in errors, write adopter docs around tasks,
   and keep the local edit-and-test loop fast.

Match proof to the contract. A database change may need ordinary commit, replay,
retry under contention, a specific runtime role, historical data, upgrade or
restore. An installed contract may need a packed consumer, a supported starter
configuration, or the user or operator journey. Choose the cases the change can
affect and use their real boundaries. Source, installed artifacts, hosted checks
and live qualification each establish different facts.

### Changes that cross a contract boundary

- **Before writing.** At the source or installed-version pin for this step,
  compare the approved behavior with the actual entry points and their callers.
  When changing shared data or a shared decision, trace the affected writers
  and readers through SQL, adapters, starter composition and fixtures as
  applicable. Record what is preserved, what changes and any gap in the
  available inputs. Where behavior depends on order, name the owner of the
  transaction, snapshot,
  clock, locks and I/O. Record which refusal wins and which effects survive
  when relevant checks fail together. Refresh affected facts if a dependency
  moves before implementation.
- **Between owners.** For a new or changed handoff, agree the contract with
  the producer and consumer before either relies on the change. Trace the
  consumer route to the authoritative facts it can read, including the keys,
  role and point at which the producer commits them. State what the consumer
  may assume, what replay retains and
  how older or restored records without the facts behave. Name the producer
  witness and the first step that may consume the guarantee.
- **At the wire boundary.** For a change to response validation, cover affected
  entries and success variants using actual producer output or its owning
  serialization contract, independently of the consumer's validation list.
  Record shape rules such as presence and nullability. When success must be
  bound to the request, map fields and relevant structural conditions to the
  input or authoritative fact they must match, or state why comparison does
  not apply. Change one bound value or shape condition at a time with earlier
  checks satisfied and verify that the intended check decides the outcome.
- **For stored data.** For a changed persisted lifecycle, use the affected
  installed paths on the same fixture store. Check retained
  identities, the facts covered by the change and prohibited writes where they
  matter. For upgrade, use the supported predecessor and check the relevant
  migration order. Derive incidental metadata from the applied history.
  Identify how a supported current or historical path produces the prestate.
  Label deliberate corruption and the bypass used.
- **Installed behavior.** When claiming a shipped default works, exercise the
  mounted entry with its shipped configuration and supported inputs. For
  changed exports or declarations, identify the affected consumer and verify
  the installed artifact through its public entry. Record where each witness
  runs if hosted or nested execution can omit it.
- **SQL and larger steps.** Record the migration order, prerequisites, shared
  carriers and any restore registration. Mark this step's new ordinary slots
  as provisional or selected. Use the slot planner in the landing procedure
  to check their UTC validity and order.
  Follow the existing preflight and admission rules. For an approved stack,
  verify this step's SQL contract and order against its pinned predecessor
  before counted implementation review. Use
  [the existing landing procedure](#derived-landing-carriers) for live slot
  selection, rechecks and rename review. Where a size budget drives the split,
  show per-PR counts for production changes, full replacement bodies, tests
  and generated carriers without counting the same lines twice. State the split
  point and recount affected steps after a material change. Each split must leave a
  correct, independently verifiable state.

For example, to prove an installed status command respects a capability, keep
the migrated data and arguments the same in both cases. With the capability
disabled, expect the existing typed refusal and no writes. With it enabled,
expect the existing success result and no writes. This catches both an
unconditional success and an unconditional refusal.

For a required pre-implementation review, give the reviewer the specification,
the baseline and the owning contracts. Ask them to reconstruct the expected
behavior and identify a plausible implementation that must fail acceptance.
Resolve material gaps in the current specification before starting. If a
material gap returns in specification review, identify the cause and its owner.
Decide whether to amend the contract, reuse a proven seam, narrow or defer the
affected step. Record the decision and remaining evidence before requesting a
focused recheck. During implementation, pause the affected work if a choice,
discovery or dependency change materially conflicts with the specification.
Record what changed, resolve it with the accountable owner and update the text.
Recheck affected dependencies and rerun affected witnesses on the relevant
candidate. When reusing evidence, record why its inputs and boundary still
apply. Preserve criterion IDs for unchanged requirements. Changes to review
criteria or risk follow [native review intent](#native-review-and-accountability).
A clean advance of main follows the review carryover rule in
[Deliver a change](../../../CONTRIBUTING.md#deliver-a-change). An ordinary migration that must move to
remain eligible follows the [landing and review procedure](#derived-landing-carriers).

## Derived landing carriers

While authoring a new plain forward under `db/platform/migrations/` before
committing, use `npm run migration:sync -- --next-slot` to allocate the next
strictly-later 14-digit UTC slot above both `origin/main` and the local working
tree, and `npm run migration:sync` (with `--no-inventory` for fast local
iteration or `--check` for a read-only drift check) to synchronize checksums
across all three plans in `config/platform-migration-manifest.json`, declared
`nativeStoreForwardClass.slots` function digests in
`config/reviewed-platform-forwards.json`, the `packages/platform/sql/`
projection, `packages/core/docs/guide/reference/sql.md`, and measured
installation inventories.

Use `npm run migration:finalize -- plan --base <main-sha> --head <draft-sha>`
to preview the ordered mapping for committed, unlanded ordinary forwards.
The plan is read-only. Run local `apply` from a dedicated worktree and supply
`--pr <number> --repository-id <id> --pr-node-id <id>` with the same `--base`
and `--head` arguments. From that worktree, run
`git rev-parse --git-path openlup-migration-grant.json` to find the fixture
location. Copy the grant JSON there as an owned regular file, then remove it
when finished. Obtain the repository and PR node IDs independently of the
grant fixture. Apply returns the SHA-256 of the
exact inventory bytes it measured. Keep this value with the grant, base and
finalized head for independent verification. Hosted reservation remains inactive.
A renamed SQL identity retains its existing review obligations.

### Replay a stack after a squash

Keep the original branch and its exact predecessor pin. A squash puts a
different commit on main. Local work and review can continue while the pin
is pending, but receipt generation requires its actual ancestry. Fetch main
and check the predecessor PR. If its original head landed through a regular
merge, use the normal receipt path.

After a confirmed squash, use a clean full-history checkout of the child.
The following command reads the predecessor from GitHub and creates one
local branch with a new signed-off commit. Supply the original predecessor
PR number, the committed child head and an unused branch name.

```sh
git fetch origin main
node scripts/agent-review-replay-stack.mjs "$PREDECESSOR_PR" "$CHILD_HEAD" "$NEW_BRANCH"
```

The command requires the existing `OPENLUP_STACK_BASE`. It verifies that
the pin is the merged PR head and reconstructs the squash on main's
first-parent line. It requires a signed-off linear child range and compares
paths, modes and blob IDs for the entire change against the replay on main.
The original checkout stays in place. The command never pushes.

A successful replay returns `verified: false`. Use a fresh worktree on the
new branch, unset the stack pin, and repeat preflight, review, receipt and CI.
A new branch carries no approvals, including SQL approvals. If a change
overlaps, has already landed in part or names an earlier version of a replayed
predecessor, recompose independently from current main. Preserve the old heads.

### When to run the landing helper

Run `npm run landing:merge` only when one of the following conditions applies.

- Git reports a conflict with `origin/main`.
- Published Tree CI (`self-check` or `native-review`) refuses a new ordinary
  migration because its slot is no longer later than the checked base, or
  `landing:merge` reports that refusal while handling another listed condition.
- A required check failed because a carrier or fix exists only on main. Name
  the carrier or fix that the branch needs.
- The merge queue removed the PR because of a conflict.

Otherwise, keep the reviewed head and arm or enqueue it. The merge queue tests
the combined tree.

From a clean committed task checkout, fetch main. For conditions other than a
stale-slot refusal, run the plain helper after fetching.

```sh
git fetch origin main
npm run landing:merge
```

If a newly added SQL migration uses a slot at or before the latest timestamp on
`origin/main`, the helper stops before builds and prints the next free UTC slot.
Run `npm run landing:merge -- --re-slot` to opt into moving that migration and
updating its registries and SQL mirror, or pass
`--target <YYYYMMDDHHMMSS>` with `--re-slot` to place the first unlanded plain
migration at a specific strictly-later UTC slot (advancing any remaining plain
migrations sequentially from there). An authored reference to the old filename
in code, tests, SQL, or documentation makes this operation refuse with file and
line locations. The changed SQL remains subject to integration review.

The helper merges the exact fetched `origin/main` with DCO sign-off; it never
rebases or pushes. Configure your Git `user.name` and `user.email` before running
it: the merge uses that identity and `-s` for your personal
[DCO certification](../../../CONTRIBUTING.md#developer-certificate-of-origin).
The helper checks the installed toolchain against HEAD before merging. If the
merge changes a toolchain input such as `package-lock.json` or `.npmrc`, it runs
`npm ci` once in the merged checkout and rechecks the toolchain once before
refreshing carriers. That install uses the shared `ai-resource-gate` helper
(`scripts/resource-gate.mjs`: `ai-resource-gate run --wait --queue-timeout 300 --execution-timeout 900 openlup:landing-build:wt<id> --`)
when `ai-resource-gate` is on `PATH` and not bypassed by `CI=true`,
`AI_RESOURCE_GATE_ACTIVE=1`, or `OPENLUP_DISABLE_RESOURCE_GATE=1`; otherwise it
falls back to an unwrapped `npm ci`. Matching inputs skip the install and the
second check.

After the merge commit is created, the CLI runs post-commit verification
(`scripts/build-packages-incremental.mjs` and `oss:published-tree -- --typecheck`)
by default and returns `verified: true` on success. Pass `npm run landing:merge -- --no-verify`
to skip post-commit verification. If post-commit verification fails, the helper
reports `OPENLUP_E_LANDING_VERIFY_FAILED` and preserves the merge commit without
rolling it back.

Authored conflicts leave the merge open for resolution. On other failures the
helper restores landing writes, aborts its merge and verifies the original HEAD,
an empty Git status and the absence of `MERGE_HEAD`. If rollback fails, inspect
`git status` and resolve the reported cleanup failure before retrying. Ignored
install and build outputs are outside Git rollback. If an install ran, you may
need `npm ci` at the restored HEAD before retrying.

The helper refreshes its carrier set with the merged tree's inventory refresh
and generators in new processes. Append-only migration entries are unioned in
slot order. Existing entries cannot be edited and new duplicate slots refuse. Issued
prefixes retain their original order. With a unique merge base, the closed
registry union admits additions and base-entry removals in the named arrays of
the publication catalogue, package boundary test and cold-consumer script. A
removal can come from either side or both. Edits to base entries, reorders and
moves between adapter classes need manual resolution and review.
The [shard weights](../../../config/vitest-shard-weights.json) are a closed union too:
the branch contributes only keys main lacks. Main's additions, recalibrations
and removals stand, and main's value wins for a key both sides added and for
`defaultDurationMs` and `schemaVersion`. A branch edit or removal of a
merge-base value, including those two fields, changes its test timeout. That remains an authored conflict
for manual resolution and review. Output keeps sorted keys, positive finite
weights and main's two-space JSON layout. GitHub can still remove a queued pull
request on a text conflict in this file; the union only removes the hand
resolution.

The [PostgreSQL suite closures](../../../config/ci-postgres-suite-closures.json) use a
parallel closed union: the branch may add new suites or append inputs to base
suites, while main's updates, narrowings and removals stand on suites the branch
left unchanged. A branch edit to `schemaVersion`, removal of a merge-base suite
or input, or divergent edits/additions on the same suite across branch and main
remains an authored conflict for manual resolution and review. Output keeps
sorted suite keys, sorted valid inputs/axes, no control-suite collisions, and
main's canonical two-space JSON layout. When introducing SQL under
`db/platform/migrations/` or `supabase/migrations/`,
[reviewed-platform-forward.ts](../../../scripts/reviewed-platform-forward.ts) also
enforces that [config/ci-postgres-suite-closures.json](../../../config/ci-postgres-suite-closures.json)
remains strictly valid and append-only.

If `landing:merge` refuses a new migration because its UTC slot is no longer
later than `origin/main`, rename the new, unlanded migration to a free UTC slot
after the migration slots on `origin/main`. Preserve the order of any other
new migrations on the branch. Update the migration registries, packaged SQL copy
and references to the old path or version. Refresh the derived files and
installation inventory, then submit the renamed migration and its resulting
changes for review. An existing review does not cover the rename.

Integration proof classifies an exact merge of the reviewed head and a commit
on `origin/main` as `derived` only for a closed carrier set: migration registry
unions, package SQL projections, publication catalogue, generated source map,
SQL reference, API snapshots, the maturity reference, settings catalogue outputs,
and current installation data. Trusted owner generators run on a temporary
prediction. API scripts and their helpers must match main byte-for-byte before
execution; so must `packages/core/scripts/documentation-contract.ts` and
`packages/ui/smoke/neutrality.ts` for the maturity reference. Candidate-only
tooling is never executed. Output must equal committed
bytes. Every SQL byte and mode must equal the mechanical merge; other changes
remain a `resolution` delta with its existing review floor. Size caps and release
fragments stay reviewed. Generator errors fail closed.

`npm run inventory:refresh` installs all five profiles in disposable local
PostgreSQL through the production migration runner and catalog projectors,
running up to three profiles concurrently by default (set
`OPENLUP_INVENTORY_CONCURRENCY` to `1`–`5` to override, and local non-CI runs
use host-local `ai-resource-gate` on the `docker-heavy` lane when present). It
measures complete hashes, counts, ledger tails and the connected handover count,
and rewrites only `current` in
[the inventory data](../../../tests/postgres/current-installation-inventory.json).
Historical pins remain frozen in the proofs or the `historical` section. Proof
requires the historical section and every byte outside `current` to equal both
parents and the fork point. CI's complete installation assertions independently
check the measured data; review proof does not substitute a guessed measurement.
The canonical manifest's current hashes must match that same data.

A landing containing only these verified carriers needs no resolution review;
a mixed landing reviews only its remaining delta. Existing `git` evidence keeps
its identity. Earlier `registry-union` evidence no longer replays as
`registry-union` if the reviewed base is anything other than the unique Git merge
base. The affected session needs a refreshed review of that carrier's
resolution. Protected-path vetoes and stack receipt rules are unchanged.

## Native review and accountability

The qualified route is fresh context, neutral input and read-only review, through
an observed local CLI session or native subagent. Count actual complete results
with distinct context IDs, independent of every author and other reviewer;
a PASS string alone is not execution evidence. The supervisor retains the
observations and checks the reports. No model API, new host or authentication
transfer is required. Receipts are process evidence, not cryptographic remote
attestation or hard signer isolation; Git hashing identifies source objects.

Write ignored `.context/scratch/agent-review/intent.json`:

```json
{ "authorSessionId": "<supervisor session id>",
  "intent": { "risk": "<prose|routine|behavior|unknown>",
    "criteria": "<approved criteria>" } }
```

Keep the intent for the life of the change (later candidates may touch more paths);
changing `risk` or `criteria` requires `prepare --new` and a full review.
A ruling that only reclassifies findings as advice or states an exclusion travels
in the brief; it does not change the intent.

For a step shared across planning, delivery and review, write the approved
public criteria once in the PR body file. Leave `intent.risk` in JSON and
omit `intent.criteria`. Use `prepare --criteria-from <public-task.md>` on
each preparation with the same body file used for the PR. Mark one block
on separate lines (the markers are optional for the inline JSON workflow).

```md
<!-- review-criteria -->
Preserve the supported inputs. Reject a duplicate without writing.
Proof: the owning test observes one write across two attempts.
<!-- /review-criteria -->
```

Check the block against the approved revision before use. The tool reads the
local text, cannot infer approval or check later GitHub edits, and includes
the block contents in the public receipt. Never use a private plan. Keep
results, retro and queue state outside. Shorten with approval or split the
scope above 4,096 characters. Use short case IDs only when needed across steps.

For either input, adapt this example to the affected contract:

```text
This change covers <one sentence describing the scope>.
In-scope behaviours: <complete list>. In-scope paths: <complete list>.
Out of scope: <one sentence>.
Proofs: <complete list of behaviour proofs, each failing when its behaviour is
reverted>; required checks: <the repository checks that must pass>.
```

Codex may omit `authorSessionId` to use `CODEX_THREAD_ID`. Refresh the local main
reference before preparation so the cheap merge preflight catches known conflicts.

```sh
node scripts/agent-review-session.mjs --help
node scripts/agent-review-session.mjs prepare [--criteria-from <public-task.md>] [--loc-override <reason>] .context/scratch/agent-review/intent.json
node scripts/agent-review-session.mjs status --explain
node scripts/agent-review-session.mjs record report.json
node scripts/agent-review-session.mjs verify
```

`prepare` measures authored production LOC added across `<base>...HEAD`
(excluding tests, `.api.md`, Markdown docs, `packages/platform/sql/`,
manifests/inventories, release-inputs, templates, and `package-lock.json`)
against the two-tier budget: target `<= 400` added lines (`401..600` prints a
warning; `> 600` refuses unless `--loc-override <reason>` or `intent.locOverride`
is supplied with a concrete cohesion rationale) and records the measured
summary on the session state for inclusion in the PR description.

`status` prints the raw recorded session JSON. `status --explain` compares the
recorded session with the local checkout (`clean`, `dirty` or `stale`), reports
the required reviewer floor (`0/1/2`), missing reports, open material findings,
repair or resolution delta scope and digest, and the next action without writing
Git objects, running generators or claiming `verify` completion.

Keep one delivery task per worktree. A fresh writer continues its existing
session. `campaignAdvisory` counts distinct failed heads. At the second,
`record` saves the report and prints the pause on stderr. While review is
unresolved, `prepare` refuses replacement, including `--new` and base changes,
even when `regroupAdvisory` shows progress. Preserve any extra work and return
to the recorded head to finish reporting. A valid same-head closure or
confirmed deferral with all required approvals can still qualify it.
An invalid scope or delta confirmation leaves the pause in force. If that
error prevents review of the regrouped head and it has no FAIL, use
`prepare --new` on the same head, tree and base with the same intent and
author. This keeps the history and requires a fresh full review of that head.
Only this restart skips merge preflight. If main now conflicts, finish review
on the bound head before preparing the resolution. Receipts still require
merge preflight.

For further edits, apply the [repair rules](../../../CONTRIBUTING.md#deliver-a-change)
and run `node scripts/agent-review-session.mjs regroup --summary "<cause and new approach>"`
once. The next distinct prepared head must complete review. More reports on
the old head do not spend this attempt. For a material failure on
that candidate, stop edits and follow the decision below.

### Bounded continuation

Finish every assigned review. Diagnose during a pause. Trace the invariant
through its owner, old states, conflicting inputs and asynchronous callers.
Reuse the design challenge. Before recording, use one identical finding
object only for independently confirmed identical state, repro, cause and
fix. Preserve both votes and separate reviewer evidence. Never rewrite
recorded IDs, combine different failures or promote delta reports.

Within approved repair scope use the plain first regroup above. When a
fresh decision is required, check for one already given. If it explicitly
delegates continuing repairs to verification, record it once with
`regroup --summary "<approach>" --decision "<ref>" --ongoing`. This starts
a repeatable chain on the same base. Never upgrade an earlier limited ruling.
For a fresh owner ruling explicitly covering the scope and one conditional
repair, append `--conditional` to `regroup --summary "<approach>" --decision "<ref>"`.
Finish the panel before recording regroup. An early ruling stays recorded,
but the writer waits for the required reports and any other assigned reviews.
Intervening reports prevent progress credit. A one-round limit, plain ruling or merge grant
cannot supply this permission. Delta review can qualify for PASS. Even
one delta report prevents that panel from earning progress. Choose full
reviews on both heads up front only when preserving that option matters.
Recover missing reports and reconcile stale evidence yourself. A host
denial blocks that action even when local evidence qualifies. Continue
independent work and escalate only the unresolved decision.

On a clean matching candidate, `status --explain` may offer
`--progress` for one repair. After the first plain regroup, recheck each
successor on the same base. Continue autonomously while every step qualifies.
A conditional owner ruling allows only one such continuation. A changed
base cannot start a repeatable chain. Each step requires full independent
reviews on both heads, explicit closure of every carried finding, fewer open
material findings and only new IDs and summaries. Deferrals cannot earn progress.

A broader review can expose more gaps even after every prior issue closed.
For a flat or rising count, use `rethinkEligible` on a plain or ongoing chain.
All other progress checks still apply. Have an independent reviewer challenge
the alternative, then run `regroup --summary "<cause and verification>" --rethink "<different method>"`.
Reuse the existing review and summary. The CLI rejects repeated method text.
The lead must also reject paraphrases and stop when no safe new path remains.
Recheck after each full panel. Either route releases just one new candidate.

The lead checks assignments and authority. If the base changed before
the second panel, verify the approved dependency landed and the ruling
still applies. Rebuild evidence on that base, including SQL approvals.
A base-specific grant cannot transfer. Confirm independently that the
remaining gaps predate the repair and have a distinct cause. A lower count
alone is insufficient. A regression, recurring cause, exhausted budget,
unresolved financial decision or change of scope, design, risk or contract
needs the accountable human. A ruling cannot override a host refusal or narrower instructions.

When eligible, run `regroup --summary "<cause and repair>" --progress` in that order.
Keep the same task, author identity and base. Prepare one
distinct descendant without `--new`. Require full review, starting with the
carried findings. Intervening evidence cancels the option. A fresh owner
ruling can supersede an unused continuation if the base or task must change.
If neither route is available
after completing the evidence, including after a spent conditional ruling,
present options and use `--decision "<fresh ruling reference>"` only after
the ruling. An old summary or merge grant cannot substitute. Keep summaries
and references public-safe. Neither route supplies PASS, waives checks or
authorizes publication, merge or release.

`verify` confirms local review evidence. Before printing a receipt, `receipt`
runs the merge preflight against the locally fetched `origin/main`, subject to
the stack rules in [Deliver a change](../../../CONTRIBUTING.md#deliver-a-change).

Each fresh reviewer supplies a complete report:

```json
{ "reviewer": "<observed context id>", "cold": true, "verdict": "PASS",
  "tree": "<reviewed tree>", "documentation": "<claims and related guidance checked; result>",
  "findings": [], "closes": [] }
```

Findings have stable `id`, `summary` and `material` fields; a later report closes
one through `closes: ["<id>"]`. Advice uses `material: false`. The `documentation`
assessment checks stale claims and related examples, including for documentation
changes. Delta reports identify `candidate.coverage.delta` and include
`"ordinary": true`. That digest covers the diff with full object names, so it does
not depend on how many objects the local repository holds. An edge recorded with
abbreviated names before this rule still replays wherever those names reproduce.
Every later preparation keeps the history, so if admission refuses such an edge,
rebuild the session in a clone holding only main and the branch: keep the events
before the refused preparation, repeat each later `prepare` at its recorded head and
record the same reports, each delta report naming its new delta.
State stays in `.context/scratch/agent-review/session.json`;
unchanged preparation preserves evidence and history. `verify` refuses dirty,
mismatched, partial or missing evidence and unclosed blockers. On the CI-only
route no reviewer report is needed. Source admission checks the live head, tree
and floor using trusted main's tooling.

```sh
node scripts/agent-review-session.mjs receipt "$PR" | gh pr comment "$PR" --body-file -
node scripts/merge-queue-check-arm.mjs "$PR" "$REVIEWED_HEAD" &&
  gh pr merge "$PR" --auto --match-head-commit "$REVIEWED_HEAD" --author-email "$AUTHOR_EMAIL"
```

Set `PR` to the PR number, `REVIEWED_HEAD` to the reviewed head SHA and
`AUTHOR_EMAIL` to the maintainer's configured author address. Receipt generation
prints the comment body; posting it is an authorized GitHub write. A new head needs a new
receipt. Hosted admission accepts the newest valid receipt from a user with
write, maintain or admin permission and binds it to the PR head and tree.
Existing receipt formats retain their identities; recorded expiry is not enforced.
A v3 receipt is printed as gzip-compressed, base64-encoded text under a dedicated
marker, below a readable summary, so API clients that rewrite control-character
escapes cannot change it; admission decodes and verifies it like any receipt.
The command refuses a compressed body over 200,000 characters.
A v2 receipt, from a session prepared on a base without the v3 review rules, keeps the raw JSON form, which such clients can rewrite; prepare on current main to get a v3 session.
The summary table is a convenience; admission verifies only the machine block.

## Merge queue

Queue Handoff serializes its admission jobs from the occupancy check through
exact-head readback. GitHub's UI and CLI retain their existing entry behavior.

The queue builds and tests the integration tree. When `main` has not moved since
the PR's latest `pull_request` proof and the PR touches no CI or reuse control
files, `reuse-gate` verifies exact-tree and base-parent equality via the attempt-1
`pr-tested-tree` artifact and skips duplicate heavy checks once all required PR checks
and optional `managed-services`/`blob-s3` lanes succeeded on attempt 1 (an `in_progress`
PR run with all required checks green but optional lanes still running reuses only the
completed lanes) while still running `dco`, `self-check`, `gitleaks` and `native-review`.
When `main` moved, `reuse-gate`
still runs `typecheck`, `self-check`, `dco`, `gitleaks`, `native-review` and the
sharded unit/integration suite on the new merged tree, and reuses only unaffected
heavy lanes (`install-proof`, `install-browser`, `managed-services`, `pgtap`, `blob-s3`) when the
merged-tree and base-move diffs stay outside their scope inputs and attempt-1
evidence is intact; whenever evidence is absent or any control path changes, the
queue runs the full suite.

For MERGE, native admission requires the event base and reviewed source as
the two group parents, in that order. A source review carries over when its
base is on main and the group tree is the reviewed tree or the clean
`git merge-tree` result on the queue base. A clean registry-carrier union or
verified derived landing also preserves review. Only the remaining resolution
needs review. The required checks on that tree cover interaction with main.

For SQUASH, the event base must be the signed group's only parent. Native
admission checks the locked queue entry against the original Queue Handoff
record, reconstructs the tree from the base and reviewed source even when
the trees match, then checks the entry again. See the
[CI evidence requirements](ci-checks.md#required-and-raw-checks).

Before each external write, recheck actual authority, the live head and the
applicable receipt. A known failed required check needs diagnosis. Conflicting
mergeability stops enqueue attempts. If mergeability is `UNKNOWN` while checking
manually, take one fresh read, then diagnose. Leave `BEHIND` to the queue. Never
use `--admin` for this route.
A non-null `autoMergeRequest` means armed; only `mergeQueueEntry` confirms queue
entry. Observe an existing request instead of repeatedly arming it.

Run the read-only `merge-queue-check-arm.mjs` preflight before the manual
exact-head merge command. Both admission paths check the active method's
`PR_TITLE` and `PR_BODY` settings independently for MERGE and SQUASH.
Matching settings only establish message format. Keep MERGE active until
[queue qualification](../plans/squash-merge-transition.md) passes. Add a
`Signed-off-by: Your Name <your.email@example.com>` line to the PR description
and keep the sign-offs on the source commits. A migration PR waits while
another migration PR is active in the queue. Both paths defer for overlapping
files, including the old side of a rename. Retry after the named PRs leave
the queue. An unverifiable historical removal holds the request even after
a method change. The preflight reports `ready` only with complete evidence. Keep the head match and recheck authority,
required checks and the receipt before the separate write.

Before switching the queue method, enable the repository Actions variable
`OPENLUP_SQUASH_EVIDENCE=enabled` for the first squash group. Leave it unset
during ordinary MERGE operation. The read-only `source` job in Queue Handoff
records the original locked PR, entry, base, group and tree from trusted main.
It runs separately from the App job. Each rebuilt group needs a distinct
record. A rerun cannot create one. Preserve the records during rollback.

A squash group must come from this repository. A fork needs a separately
reviewed same-repository branch. If the record is missing or expired, hold
admission. Check the original `source` job and the signed removal before
deciding whether to submit a fresh PR. For an authorized retest after a
failed check or timeout, rerun all jobs on the original squash group once.
Keep the same source branch, repository and head. Attempt two must run
`native-review` after eviction and pass with a current receipt. A partial
rerun can carry an earlier success and consume the only retest. A successful
retest still needs fresh delivery authority. Never automatically resubmit a
manual withdrawal.

Where activated, trusted `Queue Handoff` can insert a still-armed exact head once
after the required source successes and current native proof. At each of its two
mergeability checks, it re-reads `UNKNOWN` up to twelve times, 15 seconds apart.
Before each final read, the job checks peers again and verifies the source
run, selected review comment and both authors’ write permissions. The final
read checks PR metadata, method and unused intent immediately before enqueue. A change or
persistent `UNKNOWN` requires a fresh check. It does not arm an unarmed PR
or automatically requeue an evicted head. For PRs touching migration paths or
migration registries, it checks active entries in `main`'s merge queue first and
exits cleanly with `status: "deferred"` (leaving the merge intent unburned) when
another migration PR is already active; after the blocking PR clears and any
required `landing:merge` push runs, the deferred PR can be enqueued normally. Its App is scoped
to this repository with no bypass; its private key stays in the main-only
`openlup-merge-queue` environment, separate from release credentials. Queue
Handoff's built-in workflow token is read-only. Activation and settings remain
maintainer actions.

For a read-only Published Tree CI sample, run
`node scripts/ci-timing-readout.mjs --event pull_request --runs 20 --json`.
Each sample identifies the run, head and attempt when available. Times start at
run creation. First failure covers visible jobs that failed or timed out.
Required success covers
successful runs with exactly one successful result per required job, including
native review on PRs and merge groups. Missing or ambiguous elapsed times are
null. Count missing durations separately. Cancelled run minutes include completed
siblings. GitHub job snapshots can omit previous attempts, so use attempt-level
records for costs and compare them separately with billing. Group by workflow
revision and event before comparing percentiles. Use `--input runs.json` for
a saved array of GitHub CLI run views with jobs and set `--runs` to the sample size.

For read-only queue diagnostics, run
`node scripts/merge-queue-churn.mjs --github <since-UTC> <until-UTC> markdown`.
It reports elapsed job time, including the subset spent on repeated attempts,
and exits with status 2 for partial evidence.
For live retries, only jobs starting at or after the attempt start count toward
elapsed time within the window. Jobs that finished before that start are
carried forward even if GitHub assigned new IDs. Missing or invalid timing and
jobs starting before the boundary but finishing at or after it make the report
partial. Both carried and ambiguous jobs are excluded from time and first
failure attribution. Mark carried jobs with `reused: true` in offline evidence.
Use `--offline [json|markdown] < evidence.json` for a saved sanitized
evidence object. Add `--stdin < envelope.json` to the live command to supply
an object with optional `priorSnapshot`, `subjects` and `attestations`.
Both modes read at most 8 MiB from standard input. The report labels
independently attested links and leaves unsupported historical links unknown.

On `pull_request`, `native-review` runs as soon as the fast mechanical checks
(`dco`, `typecheck`, `self-check`, `gitleaks`) pass, in parallel with `test` and
`install-proof` (all six mechanical checks plus `native-review` remain independently
required by `Queue Handoff` and the protected-main ruleset). When no receipt comment
exists for the current head (and no malformed receipt comment is present),
`native-review` fails fast so review status is reported immediately instead of idling.
`merge_group` runs and `pull_request` runs that already have a current-head or
malformed receipt comment retain the bounded three-minute wait. Where it is
activated, a new receipt comment from an owner, member or collaborator with
write, maintain or admin permission starts the trusted
[receipt rerun](../../../.github/workflows/native-review-receipt-rerun.yml). It reruns the
failed jobs once, with the built-in token's `actions: write`, when the newest
run for the PR's current head, branch and repository is complete and `native-review`
is its only failed job — either immediately on `issue_comment` (`created`) if the run
already completed, or on `workflow_run` (`Published Tree CI`, `completed`, attempt 1)
if the trusted receipt comment was posted after `native-review` started while heavy
jobs were still in progress. After an automatic rerun, confirm that the PR entered the
queue: whether Queue Handoff fires for an attempt requested with the built-in token
is unwitnessed until the first hosted rerun. In any other state, after a PR
`native-review` failure or receipt timeout, submit or check the receipt and rerun
the failed `native-review` job within rerun authority. A group timeout needs a
requeue under merge authority. After a same-head failed-check or timeout removal,
the preflight requires a passing rerun of the removed merge-group commit with
all required checks successful. A second removal of the same head stops routine
re-arming. A conflict removal without a merge-group commit is not counted;
the live mergeability check holds any conflict that remains on the head.
A manual removal without a merge-group commit is not counted when GitHub's run
records show that it concerned an older head: every source run of the head being
armed was created after the removal, and the removed entry had no merge-group run.
The preflight holds when it cannot show this, for example for the same head or for
a removal older than 30 days. A new commit clears the same-head case. An older
removal, or an entry that had a merge-group run, needs a new pull request.
Diagnose any hold before considering further action. Missing or late
receipts require a receipt fix. A timely
valid receipt rejected without a conflict is a defect to diagnose.

The admission script comes from trusted main, but the job YAML comes from the
candidate. A successful same-name no-op could bypass admission. Review of changes
to that machinery is the in-repository control; a ruleset-required workflow
pinned outside candidate control requires a separate settings decision.

## Durable programme gate evidence

Programme gates (`G3`, `G4`, `GS`), stability promotions (`@experimental` to
`stable`), and release-readiness verdicts require reproducible, persistent
evidence outside `/tmp` or ephemeral working scratch:

- **Published artifact binding.** A gate covering an installed starter or
  carrier release must cite the exact published npm version and tarball digests
  (candidate tarballs alone may exercise pre-release builds, never close a
  published-release gate).
- **Reproducible verification & visual trail.** Persist exact commands, log
  excerpts, carrier/build digests, and `320px`/`1280px` visual captures (or a
  deterministic repository regression test exercising the same path without
  `/tmp` files).
- **Explicit owner authorization.** Record explicit maintainer/owner approval
  before closing numbered programme gates (`G4`, `GS`), promoting public symbols
  out of `@experimental`, or publishing a new npm release set.
