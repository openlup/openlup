# Development, diagnostics and releases

Status: current contributor guidance for stable 1.x.
Audience and purpose: contributors and maintainers following a change from local
verification through a pull request to a package release on npm, or to an
optional source preview, which carries no package.
The [stable API policy](../../packages/core/docs/guide/reference/stability.md#public-api)
and [install support policy](../../.github/INSTALL_SUPPORT_POLICY.md) define the
release’s commitments. A successful contributor check alone does not qualify a deployment.

## Start with the right route

Run contributor commands from the repository root of a dedicated task worktree,
using Node 24.24.0 and npm 11.21.3. CI, release workflows and local `.nvmrc`
pin the same runtime (the bundled npm is 11.21.3). Package commands below
explicitly select their workspace. A maintainer's installed local helper may create that worktree and
mirror the required CI commands; it is not a public npm dependency. Other
contributors use the public commands in [CONTRIBUTING](../../CONTRIBUTING.md#required-and-raw-checks).
Never edit, install or test in a maintainer's coordination checkout.

The stages below are sequential, but CI jobs and Sonar analysis run in parallel.
Local success is preparation, not proof that a hosted run or release succeeded.
The step-by-step order for one change is
[Deliver a change](../../CONTRIBUTING.md#deliver-a-change).
Release preparation and authorization follow
[package release policy](../../.github/VERSIONING_AND_EOL.md#package-releases).

| Stage | Trigger and executor | Checks and next step |
| --- | --- | --- |
| Draft PR | Authorized branch push and PR creation | Sonar can analyze it. Published Tree CI jobs skip drafts; skipped jobs are not passing evidence. |
| Ready PR | Non-draft PR opened, reopened, updated or marked ready | Published Tree CI runs six mechanical checks and separate raw diagnostics on the integration merge ref; native admission checks review evidence. See [Deliver a change](../../CONTRIBUTING.md#deliver-a-change). |
| Merge queue | Required source checks pass and the PR is enqueued | Checks run on the actual group tree. `autoMergeRequest` means armed; `mergeQueueEntry` confirms queue entry. See [queue mechanics](../../CONTRIBUTING.md#merge-queue). |
| Main | A queue landing produces a main push | Expensive commands reuse a complete successful merge-group run only for the exact same commit; otherwise they run again. DCO, policy/neutrality and secret checks run for the push; Sonar updates its main analysis. Native admission does not run on main pushes. A merge is not a release. |
| Package release | Authorized dispatch of `publish-package.yml` for a reviewed SHA on main's first-parent line, package `all` (the set) or one package, the version, and exact notes | Unprivileged preflight refuses while any package release or publication is in flight, checks ancestry, contexts and versions, packs and scans every tarball, and decides each package by its tag, release and npm state before protected release approval. One approval covers the set; the release App creates each annotated tag `openlup-<package>-v<version>` on the target and its immutable release. |
| npm | Published package-release event from the release App | Package workflow independently checks identity, tag and tarball, re-reads npm, then publishes with OIDC provenance under `latest`. Verify its observed result; publication does not update an adopter. |
| Source preview (optional) | Authorized dispatch for reviewed SHA on main's first-parent line, next ordinal and exact notes | A source snapshot with no package. The release workflow validates the tree, creates and verifies the immutable source preview. |

Dependabot PRs are a special case: Published Tree CI selects them only for a
human `ready_for_review` event. They are update signals, not a direct merge
route; apply accepted changes on a signed branch, keeping the committed contract
snapshot unchanged for dependency and lockfile PRs. Release preparation refreshes
it with `node --experimental-strip-types scripts/source-release-preparation.ts --write`.
See the comments in [Dependabot configuration](../../.github/dependabot.yml).

## What each diagnostic proves

Commands in this table run from the task worktree's repository root unless a
workspace is explicitly selected. Detailed selectors, prerequisites and limits
remain in [Test scope and diagnostics](../../CONTRIBUTING.md#test-scope-and-diagnostics).

| Tool or command | Purpose and execution owner | Blocking status and evidence |
| --- | --- | --- |
| `npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression <changed-path>` | Fast local structural feedback after edits; installed pre-commit scans staged TS/TSX. | Fix violations before committing. Keep `--no --` to avoid fetching another package. CLI output names the rule. |
| `npm run lint` | File-wide suppression hygiene, ast-grep scans/rule tests, ESLint and import boundaries; local and CI `typecheck`. | Required. npm prelint builds Core, Outbox and Platform first; it is not just formatting. |
| `npm run oss:published-tree -- --typecheck` | TypeScript projects checked against tracked preview compatibility debt; local and CI `typecheck`. | Required. Not equivalent to claiming zero compiler diagnostics. Run `npm run pretest` before invoking directly after package-source edits. |
| `npm run oss:published-tree -- --policy` and `--inventory` | Publication classification, documentation ownership/navigation and tree inventory; local and CI `self-check`. | Required. These check structure and recorded obligations, not the truth of arbitrary prose or runtime behavior. |
| `node scripts/verify-local.mjs --plan` (optionally `--json`, `--pgtap`, `--layered`) | Read-only explanation of the selected local phases, including owners, reasons, prerequisite order, commands and resource profiles. Works before review on a dirty task worktree without dependencies. | Planning only; no checks, scratch output, review validation or verification evidence. Unknown Git scope exits 2 and retains all obligations. Package discovery and root tooling selection retain their existing owners. |
| `node scripts/verify-local.mjs` (add `--pgtap` for DB inputs or an explicitly requested diagnostic) | Optional full local command set after committed native review; one install and root run, serialized builds/package gates, fixed existing resource profiles when the optional broker is present. | Optional local mirror of the required hosted commands; [contributor commands](../../CONTRIBUTING.md#required-and-raw-checks) own scope and limits. Logs retain exits, timing and the first root-worker observation. No hosted admission, new stamp, retry or cached pass. |
| `node scripts/verify-local.mjs --layered` | Opt-in local affected-test selection after the same fast phases and package gates; `--plan --json` shows the exact `npm test -- <paths>` command or a zero-test skip. | Full ten-shard Vitest coverage remains in hosted CI and Merge Queue. The default local command still runs `test:scoped`. |
| `node scripts/agent-review-session.mjs verify-command -- <heavy required command>` | Native review verification before and after the command, with unchanged HEAD tree and clean worktree; optional installed host resource broker. | Command wrapper; preserves underlying commands but does not attest completeness of selected commands. Before starting, it predicts merge/carry-over against locally fetched `origin/main`; refresh that ref first. The [canonical wrapper limits](../../CONTRIBUTING.md#local-stack-bases-and-heavy-verification) include local review of unlanded stacks. It adds no proof lease or policy/inventory check. Independent PRs use their normal base; stacked PRs export the exact `OPENLUP_STACK_BASE`. No cache, hosted receipt, settings change or merge authority. |
| `node scripts/public-ci-neutrality.mjs --base-commit <full-base-sha>` and UI neutrality smoke | Tree-wide shrink-only neutrality and portable UI boundary; local and CI `self-check`. | Required. Use the exact event/comparison base, not a guessed latest main. |
| Shared `scripts/packages/required-package-gates.ts` in [required checks](../../CONTRIBUTING.md#required-and-raw-checks) | Discover each publishable workspace and its required scripts; cold-pack the current set, check all APIs, then run each owning required batch with the same artifacts. Core retains mechanical CI obligations and uses dependency-regression admission instead of the absolute release audit; Outbox owns schema/SQL/replay. | `install-packages` follows both builds in its own checkout, independently of root tests; the required `install-proof` aggregate also requires six browser shards consuming its verified manifest and tarballs. Local package preparation and tests remain serial because they share build outputs. Missing routes, artifacts or runtimes refuse. Future modules use the same semantic consumer proof; only SQL modules require a database. |
| `npm --workspace @openlup/core run ci` | Package coverage, runtime imports, type smoke, API snapshots, docs, release checks and packed-consumer smoke; local and CI `install-proof`. | Standalone `ci` includes the full live audit. Required PR/queue proof uses the shared API phase plus `ci:required` and dependency-regression admission, with manifest/commit inputs. Manual mode still builds/packs; supplied mode executes the same assertions without repacking. Separate from root Vitest discovery. |
| `npm run test:scoped` locally; `node scripts/ci-vitest-shard.mjs --shard N --total 10` in CI | Root Vitest; see [testing](../../CONTRIBUTING.md#test-scope-and-diagnostics) for discovery, selection and weighted sharding. | Required `test` aggregates all ten root shards and pgTAP and refuses failure, cancellation or skipped dependency jobs. Individually skipped cases remain missing proof. Package gates remain separate. |
| `node scripts/public-ci-pgtap.mjs` | Shipped SQL tests against the committed managed baseline and forwards on the digest-pinned stock PostgreSQL 17 image with the [managed-compatibility adapter](../../tests/postgres/managed-compat/supabase.sql) and checksum-pinned pgTAP, pg_cron and `pg_prove` packages; local and CI `pgtap`. Requires Docker only: no Supabase CLI and no npm install. | Required in CI through the `test` aggregate; a raw diagnostic locally. Start, replay, cleanup failures and unexplained new failures block delivery under contribution rules. `node scripts/pgtap-parity.mjs` compares TAP logs, snapshots and fingerprints. |
| `npm run build` and subscription-profile build | Install/build proof for reference profiles; local and CI `install-proof`. | Required. A build does not prove a browser journey, live provider or production deployment. |
| `npm run check:dco-signoff -- <full-base-sha> <full-head-sha>` | Sign-off on the full commit range; local and CI `dco`. | Required. Empty ranges and malformed identities are not success evidence. |
| Gitleaks | Secret scanning in CI `gitleaks`: the non-empty pull-request or merge-group commit range, or the complete history when that range changes `config/gitleaks.toml` or `.gitleaksignore` and on main pushes. Range scans cover everything that reaches `main` only while its merge queue is ALLGREEN, merges one entry per group with the MERGE method and has no bypass actor; changing those settings needs this scope reviewed again. [Queue qualification](plans/squash-merge-transition.md) requires evidence before switching methods. Unpacked tarballs in release preflight and package workflow. | Required in those owners. Use pinned configuration/version and redacted logs; it is distinct from local publication leak checks. |
| Native session review and `native-review` | Independent semantic review through native subagents or a qualified local CLI, bound to candidate, scope and criteria; hosted receipt admission after mechanical success. `node scripts/agent-review-session.mjs status --explain` inspects local candidate alignment, required floor, open findings and delta scope without running `verify`. | Required for registered agent tasks; hosted status depends on explicit activation. `--explain` never declares readiness. Review does not grant publication or release authority. |
| SonarQube Cloud automatic analysis | Additional security/reliability findings on PR pushes and main, using configured source/test scope. Runs in Sonar Cloud, not a local scanner or Actions job. | Advisory pilot; no required status, coverage import or per-PR token/login. A hotspot needs contextual review, not automatic classification as a vulnerability. |
| Dependabot | Scheduled dependency/Actions update proposals; security-update activation is a separate repository setting. | Triage signal, not test evidence or automatic approval. |
| `npm run packages:check -- --cold --out <outside-checkout-directory> --release-tag openlup-<package>-v<version>` | Inventory-based prerequisite builds and selected-package pack from cold generated output; local release proof and hosted pack/preflight. Use `--release-set <version>` for the whole set. | Release prerequisite, including a fresh full production audit before retaining artifacts. Does not publish. Requires a clean committed candidate; a working-tree preview is separate evidence. |
| `gh release verify <tag> --repo openlup/openlup` | GitHub attestation of the immutable release/tag; maintainer preparation and hosted release/package workflows. | Release evidence. It does not establish npm publication or an adopter installation. |

Core's `ci` includes license allowlisting, production-dependency SBOM and audit,
pack budgets, declaration snapshots and publish-control checks. See its
[command manifest](../../packages/core/package.json),
[release gates](../../packages/core/release-gates.json) and
[contribution guide](../../packages/core/CONTRIBUTING.md).
Admission compares dependency changes with the exact base; a new advisory for
an unchanged inherited dependency does not freeze unrelated merges. Publication
packs run the full selected dependency audit again, including standalone locks,
and a publish-only retry cannot reuse an earlier attempt's audit. See
[dependency security and required checks](../../CONTRIBUTING.md#required-and-raw-checks).
Root dependency updates and core's standalone production audit remain distinct scopes.
The reference root, Core and Platform require Zod `^4.6.6` to reject oversized
constrained collections before parsing each element (GHSA-mrhx-c7xc-m3w5).
Keep both the workspace lock and Core's standalone lock at a fixed version.
The root's scoped `@vercel/cli-config` override removes its older production
Zod 4 copy; upstream still pins that copy, so changing only the direct dependency
would leave the advisory reachable. This override does not change development
tools that require Zod 3. Existing API and consumer gates remain required; the full production audit
is required for publication as described above. No audit allowance or test
retry is added.
Core's build explicitly loads its existing development-only Node declarations
for the standard `URL` type referenced by Zod's declarations. This adds no
runtime import or dependency; declaration checking remains enabled, and the
installed NodeNext and browser/Bundler consumer proofs still apply.
Playwright specifications and explicit database/browser reference evaluation do
not become mandatory per-PR execution just because their files exist; follow
[execution ownership](../../CONTRIBUTING.md#contribution-checks) and the
[selected subscription evaluation](SUBSCRIPTION_REFERENCE.md).

### CI image mirror and container pulls

The [CI image mirror](../../.github/workflows/mirror-ci-images.yml) and shared
[image reader and pull loop](../../scripts/ci-image-pull.mjs) use only the
committed [image inventory](../../config/ci-images.json); see
[CI image mirror](../../CONTRIBUTING.md#ci-image-mirror) for pull budgets,
digest-only verification, disposable PostgreSQL timeouts and workflow permission
rules.

Apply the [owner setup requirements](../../CONTRIBUTING.md#ci-image-mirror) in
organization **Settings → Packages → Package Creation**. After the first
authorized mirror run, open each mirror under **openlup → Packages**. Use
**Connect repository** to link `openlup/openlup`, **Package settings → Manage
Actions access** to grant the required access if inheritance does not already
provide it, and **Danger Zone → Change visibility** to set the required
visibility. Confirm anonymous pulls after applying the settings. See GitHub's
[package access and visibility procedure](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)
and [repository linking procedure](https://docs.github.com/en/packages/learn-github-packages/connecting-a-repository-to-a-package).

### Benchmark portable Outbox claims

Run the [claim benchmark](../../scripts/benchmarks/outbox-claim.sql) in an
empty disposable PostgreSQL 17 database with `auto_explain`. The script installs
the unmodified standalone migration within a transaction. Its bytes match the
Native platform's communications Outbox migration. Each run rolls back schema,
fixture and index changes.

From the repository root, start a local container without network access and
run each variant three times.

```sh
benchmark_container=$(docker run --rm --detach --network none \
  --env POSTGRES_HOST_AUTH_METHOD=trust \
  --mount "type=bind,source=$PWD,target=/repo,readonly" postgres:17) || exit 1
trap 'docker stop "$benchmark_container" >/dev/null 2>&1 || true' EXIT
benchmark_log_dir=$(mktemp -d) || exit 1

# The entrypoint's temporary initialization server only listens on a Unix socket.
ready_attempts=0
until docker exec "$benchmark_container" pg_isready -h 127.0.0.1 -t 1 -U postgres >/dev/null 2>&1; do
  ready_attempts=$((ready_attempts + 1))
  if [ "$ready_attempts" -ge 30 ] ||
    [ "$(docker inspect --format '{{.State.Running}}' "$benchmark_container" 2>/dev/null)" != true ]; then
    printf '%s\n' 'Disposable PostgreSQL did not become ready over TCP.' >&2
    docker logs "$benchmark_container" >&2
    exit 1
  fi
  sleep 1
done

for terminal_rows in 10000 100000; do
  for replicate in 1 2 3; do
    for variant in baseline prior pair; do
      docker exec "$benchmark_container" psql -X -h 127.0.0.1 -U postgres \
        -v history_rows="$terminal_rows" -v variant="$variant" \
        -f /repo/scripts/benchmarks/outbox-claim.sql \
        >"$benchmark_log_dir/$terminal_rows-$replicate-$variant.log" 2>&1 || exit 1
    done
  done
done
printf 'Logs in %s\n' "$benchmark_log_dir"
```

Each fixture has 1,000 ready target events in 1,000 aggregates, 20,000 ready
events for a separate known handler and either 10,000 or 100,000 compacted
terminal events. Read the fixture summary for oldest ready age and average row
bytes. The log contains nested plans with buffer counts for one representative
batch and elapsed database time for 40 batches of 25 rows with acknowledgement
through the installed SQL functions. `prior` adds the managed aggregate
predecessor index. `pair` also adds its ready-claim index.

On PostgreSQL 17.11 (arm64 Docker, source base `9a6270350`), three runs
per variant produced these medians. Index size is the total for the table
after the synthetic drain.

| Terminal rows | Variant | Drain in ms | Events per second | Index MiB |
| ---: | --- | ---: | ---: | ---: |
| 10,000 | Baseline | 425.01 | 2,353 | 5.26 |
| 10,000 | Prior | 363.11 | 2,754 | 7.38 |
| 10,000 | Pair | 302.40 | 3,307 | 9.05 |
| 100,000 | Baseline | 285.23 | 3,506 | 17.52 |
| 100,000 | Prior | 239.26 | 4,180 | 19.65 |
| 100,000 | Pair | 254.71 | 3,926 | 21.34 |

The oldest ready target was 41 days and 16 hours. The compacted terminal
rows averaged 214 bytes per row. The planner used the extra ready-claim
index in the 10,000-row exhausted-candidate scan. At 100,000 rows it used the
base status and availability index for that scan and the added predecessor
index for the ordering barrier. Compare variants within a fixture, where the
initial queue is the same. The larger fixture chose a different plan.

The measurements cover one local synthetic fixture and the database part of a
serial drain. They exclude handler I/O, long-running writer contention,
concurrent workers and index-build impact on an operating system. Keep the
claim protocol and compaction behavior unchanged while qualifying any forward
index on both fresh and upgraded portable installations.

## Local maintainer layer

Without that private helper, use the public `node scripts/verify-local.mjs`
route in [required and raw checks](../../CONTRIBUTING.md#required-and-raw-checks).
Use `--plan` before review to inspect the same local obligations without running
them. The [workflow record](plans/delivery-workflow.md) distinguishes this
implemented explanation from future proof reuse and admission work.
It runs the existing local equivalents rather than replaying all hosted jobs:
one `test:scoped`, with no additional local shards or GitHub-only event checks.
It uses existing broker profiles automatically when available and runs the same
native wrapper directly otherwise. It does not install or impersonate the
maintainer layer.

Where installed, `openlup-dev doctor` diagnoses prerequisites and installation
or workflow-mirror drift. It is not a substitute for candidate verification.
After committing and recording required native reviews, `openlup-dev verify`:
- checks the workflow mirror and the shared lock;
- runs the mechanical equivalents locally, in an environment like a hosted
  runner's: a temporary directory outside every checkout, four Vitest workers
  and no global Git identity;
- must mirror the required root `npm run test:scoped` route; pgTAP remains a raw
  diagnostic selected with `--diagnostics` or when the range reaches database inputs;
  an older helper that calls `test:required` needs updating before it can verify this tree;
- adds publication leak checks and advisory release eligibility.

Its logs identify each command and exit code. Read `REQUIRED PASS` separately
from `DIAGNOSTICS RED`. A pass on a worktree that stayed clean for the whole run
records a stamp of that exact tree.

Installed pre-commit checks staged structural violations; commit-message checks
require the configured identity and sign-off. Pre-push rechecks current review
and publication leak evidence. A hook pass is not a hosted CI pass, which is the
required verification. `leak-check` inspects what the range would publish;
`release-check` is advisory and can report `CANNOT-DECIDE`. Neither replaces
release prepare or release attestation. Installation and changes to this local
layer remain maintainer-controlled and outside the public tree.
All required source and merge-group CI commands still run.

## Profiling managed database queries

The [managed query benchmark](history/managed-query-baseline-2026-11-19.md)
runs the installed ATP and OMS statements on a disposable local database.
Use it to compare plans, timing samples, date filters, and hot-SKU contention.

## Measuring delivery improvements

Use the [manual agent regression procedure](plans/agent-dx-regression.md) as a
pre-release measurement supplement to M19 A5. Its four tasks and local candidate
rehearsals remain separate from the full blind adopter journey and
[first-party consumer evidence](../../packages/core/docs/guide/reference/stability.md#release-evidence).

Record measurements in the existing task evidence, with actual candidate,
workflow run and attempt identities; no separate tracking service is needed.
Compare like work: a new package or API contribution, an existing-package repair,
and metadata-only delivery have different costs. Retain failed attempts and
recovery work. Two log files for one run are one attempt.

Use the same start in both routes: the functional scope is ready to stabilize,
before version bumps, release notes, pins, release-contract generation and any
route-specific maintainer reading, review or verification. Include this
preparation in the comparison. If that start cannot be reconstructed for the
baseline, report the missing cost as unknown; timing only the stabilized
candidate cannot establish a net saving.

Record these milestones separately: stable signed candidate; source checks green
and native admission; queue arming, group admission and merge; main checks green
and exact release preflight; protected release approval; every publisher job
complete; and complete consumer, integrity and provenance proof. PR creation or
publish exit zero is not the final milestone. Where completion still requires
manual observation, include that work rather than claiming an autonomous result.

Report total elapsed time, integrator active work, maintainer wait, other external
wait and runner/job seconds separately. Agent-controlled critical-path time uses
non-overlapping intervals excluding maintainer wait; parallel job durations are
not added to it. Record full reviews and verifies, questions, MFA interactions,
failures and manual recovery. Do not invent token or monetary costs without
telemetry.

Evaluate the next two naturally needed comparable sets, each with its own
required release approval; do not publish empty benchmark versions. Check whether
the combined route actually removed a second preparation PR and delivery cycle,
and whether repeated routine decisions disappeared. A working target is 20% less
agent-controlled time from the common start to final proof, including tool repair
and operation cost. Two observations detect obvious regressions; they do not
establish an average effect for every contribution class. Break-even divides
implementation and maintenance hours by active-work hours saved per comparable
set. Unknown savings or frequency means unknown return. Report safety improvements
separately if speed did not improve; local replay alone does not prove a live gain.

## Measure package coverage

Use a scoped Vitest V8 report to identify test gaps before proposing coverage
thresholds. An explicit source filter includes files the selected suites never
load. Start from a repository checkout with the locked dependencies installed.

```sh
set -e
npm --workspace @openlup/core run build
npm --workspace @openlup/outbox run build
npm --workspace @openlup/platform run build

coverage_dir=$(mktemp -d)
measure_coverage() {
  (
    cd "$1"
    time -p env CI=1 npx --no -- vitest run --config vitest.config.ts --maxWorkers=2 \
      --coverage --coverage.include="$3" --coverage.reporter=json-summary \
      --coverage.reportsDirectory="$coverage_dir/$2" "$4"
  )
}

measure_coverage packages/platform payments 'src/payments/**/*.ts' test/payments
measure_coverage packages/platform subscriptions 'src/subscriptions/**/*.ts' test/subscriptions
measure_coverage packages/outbox outbox 'src/{worker,postgres}.ts' test

node - "$coverage_dir" <<'NODE'
const { readFileSync } = require("node:fs");
const { join, relative } = require("node:path");
const directory = process.argv[2];

for (const scope of ["payments", "subscriptions", "outbox"]) {
  const { total, ...files } = JSON.parse(readFileSync(join(directory, scope, "coverage-summary.json"), "utf8"));
  console.log(scope, total.lines, total.branches);
  for (const [file, { lines }] of Object.entries(files).sort()) {
    const label = lines.total && lines.covered === 0 ? "zero" : "included";
    console.log(label, relative(process.cwd(), file), lines.covered, "/", lines.total);
  }
}
NODE
```

Local baseline on source `4391c8be3` with Node 24.22.2 and Vitest 4.1.12
(arm64 macOS). Coverage totals matched in two runs. Wall time includes the
test command and coverage report and excludes workspace builds.

| Suite | Tests | Source files | Files with zero covered executable lines | Lines | Branches | Wall time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Platform payments | 835 | 90 | 11 | 67.01% | 65.74% | 6.77–12.01 s |
| Platform subscriptions, including renewal | 416 | 57 | 7 | 58.40% | 52.09% | 2.28–2.29 s |
| Outbox worker and PostgreSQL adapter | 37 | 2 | 0 | 85.61% | 70.75% | 4.30 s |

Within Outbox, the worker covered 111 of 119 executable lines and the PostgreSQL
adapter covered 14 of 27.

Treat each zero as a gap in the selected suites. For example, the subscription
suite leaves `nativeSubscriptionBinding.ts` at zero. The installed-consumer
and PostgreSQL test suites can exercise behavior outside this measurement.
Use those suites to verify SQL semantics, race handling and installed
composition.

## Reading results and recovering

At the 2026-10-04 checkpoint, merged main was
`e7f352bd788c6f2557316c3abde5e000772d583d`: [run 37196000352, attempt 1](https://github.com/openlup/openlup/actions/runs/37196000352)
passed six mechanical checks and `test-full`; `pgtap` retained twelve named
failing files, and native admission was skipped on the main-push event.
Later checkpoints closed those pgTAP files. The
[current diagnostic record](plans/public-ci-known-red.md#current-checkpoint)
gives source/group/main provenance, assertion counts and remaining obligations.

The 2026-10-02 settings inspection found the native queue and npm-stage
variables enabled and the ruleset requiring six mechanical statuses plus
`native-review`. This is dated activation evidence, not a promise about another
repository or future settings.

When a branch's review scripts are older than trusted main's, run the receipt
from a clean checkout of the fetched, trusted main in the branch's working
directory: `node /absolute/path/to/trusted-main/scripts/agent-review-session.mjs receipt PR_NUMBER`.
It reads the branch's existing session with main's rules. Keep the stack pin.

The admission job's workflow trust boundary is described in
[Merge queue](../../CONTRIBUTING.md#merge-queue). SQL approval mechanics remain
in [Data and migrations](DATA_AND_MIGRATIONS.md#co-located-sql-and-approval-pins).

An aggregate Actions workflow can be red while its required statuses are green.
Inspect the individual job and its raw log, exact SHA, event, run and attempt.
Skipped, cancelled or timed-out execution cannot prove a passing check. The
[diagnostic debt record](plans/public-ci-known-red.md) distinguishes the current
last recorded SQL closure from archived failures; neither is permission to ignore a red
run. Compare failures with the exact base; disclose new failures and missing
execution. Required success is not complete-suite success.

Before retrying, classify the first causal failure from the stage log and run
identity. Reproduce an assertion or contract failure with a focused check, then
confirm the fix there before repeating the full gate. For confirmed resource
admission or infrastructure failures, record the cause and what changed before
using the existing retry route and budget. For a missing prerequisite, stale
candidate or missing review evidence, resolve the named refusal first. A test
timeout without broker evidence is not an admission timeout. If the cause is
unclear, retain the log and diagnose it before retrying.

When assessing a repair loop, record three times in the existing task evidence:
stage execution, resource or dependency wait, and elapsed wall time from the
start of the failed run to the end of verification after the repair. Include the
time between runs in that last figure. Use recorded start/end times and
scheduler logs. If a stage timer combines execution and wait and the log cannot
separate them, record the combined time and mark the split unknown. Overlapping
stage waits are not additive wall time. For a proposed reuse, subtract the cost
of collecting, validating and restoring evidence from the work it would save,
and distinguish that estimate from an observed saving.

Fix named local violations rather than bypassing hooks. A busy verification lock
belongs to another run; wait without removing it. Workflow-mirror drift needs
maintainer recovery. For missing native evidence, receipt timeouts or queue
recovery, follow [Deliver a change](../../CONTRIBUTING.md#deliver-a-change).

For Sonar, fix confirmed new defects in the PR and inspect the next analysis.
Triage existing findings separately by impact; do not bulk-clean unrelated code
or turn a pilot gate into a required check without a new decision. If App access
is revoked, analysis may stop; it is not a new merge blocker in this pilot.

## Release operator record

On the designated host, create `~/.openlup-releases` outside the checkout
and a private subdirectory for this set, both owned by the operator with mode
`0700`. Use the direct child name for `--record`, for example `rel-127`.
Start with an ASCII letter or digit and use at most 96 letters, digits,
dots, underscores or hyphens. Keep only unlinked files in this directory
and its packs folder. Preserve the whole directory as restricted evidence. Start the clock
at preparation and repeat status after an interruption.

```sh
npm run --silent release:set -- plan --version <version>
npm run --silent release:set -- prepare --record <directory> --version <version>
npm run --silent release:set -- status --record <directory>
```

Continue the [release procedure](#releasing-a-package). On the clean detached
integration commit with reviewed `notes.md`, use `run --record <directory> --pr <number>`.
It checks the merged PR when creating the local candidate, cold-packs into a new
packs directory, and qualifies the candidate. Existing candidate records use the
same offline verifier. Review the record and notes before any external action.
Use `verify` to check the local evidence and `resume` to continue with the same
inputs. Supply the record on every call. Add `--summary` for one line.

The designated host owns live checks and writes. Keep the standing monitor
active until the next action or record the pending trigger at handoff.
This CLI never dispatches, approves, publishes, merges or retries an external
write. With separate authority, record `run --event dispatchIntent` immediately
before dispatch. Unknown outcomes stay uncertain. Reconcile the run, target,
notes and attempt using the release procedure even when the run list is empty.
After reconciliation record `resume --event observeApproval --run <id> --attempt <n>`.
If main advanced, the log keeps the intent and actual revisions and checks
first-parent history and the publication audit again. Observe protected approval
separately. Use the same dispatch for publish and the exact core publisher for
registry. For qualification through consumer use the same successful registry
tutorial run and attempt after independently matching its receipt to the set
and checking each milestone, including starter availability outside Actions.
Record the verified milestones in order
with the same options for `publish`, `registry`, `qualification`, `tutorial`,
`image`, `starter` and `consumer`. For overlapping work keep actual job
timestamps and retries alongside the log. Use `--lane` only for an interval
entirely attributable to machine, queue, registry, agent or human time.
The operator's JSON `intervals` associate each completed interval with the
ending checkpoint, its run and attempt when available, and attributed time.
Unclassified gaps remain unknown. Times are milliseconds since epoch or elapsed
milliseconds. Completion describes the operator log. Independently validate the
release, all required jobs and clean starter availability before reporting success.

When a writer is active or the record changes during verification, the CLI
reports `writerBusy`. Reconcile the writer and read again. Use the JSON
`reason` and `nextAction` on refusal. For `versionMismatch` check the
selected directory and version without replacing the record. Use a clean
detached integration for creation and verification. For `checkoutRequired`
return to the retained target in a clean detached worktree before checking
the record again. If qualification stopped before the candidate checkpoint,
find the reviewed target in `candidate.json` and confirm it against the merged
preparation PR before resuming. Pass `--pr` when creating a candidate. Hosted reads need
GitHub CLI under /usr/bin or /usr/local/bin, Homebrew under /opt/homebrew/bin
on macOS, or the GitHub CLI folder under Program Files on Windows. Only an
authorized host can use `run` to record dispatch intent. A read cannot grant
permission to dispatch.

Restore the whole directory and detached checkout for inspection. Copies are
read-only. An abandoned writer lock, a partial artifact, a changed target or loss
of the original host requires reconciliation. Never clear a lock on a timer.
Preserve partial evidence separately. Start a new record after a replacement
integration and retain earlier attempts in the elapsed-time report.

## Releasing a package

The [OpenLup release skill](../../.agents/skills/openlup-release/SKILL.md)
guides preparation, public updates and post-publication verification.

The [versioning policy](../../.github/VERSIONING_AND_EOL.md#package-releases)
owns the coherent package set, version model, release permissions, setup,
refusals and recovery. The [package inventory](../../config/openlup-packages.json)
determines the publishable set. Source snapshots are separate. The sequence is:

1. Before the bump, run `npm run release:docs-pass`, adding `-- --website <path>`
   when an openlup.com checkout is available, and attach its output to the
   preparation PR. Run `npm run release:docs-pass -- --forecast <version>` before
   packing or installing, and repeat after editing the prepared page. From the
   1.26.0 baseline the set bump verifies the preceding package tags at one commit,
   preserves historical pages with only release-link updates, and reserves one
   slot for the new page and one for the following simulation. It keeps any larger
   approved allowance. Byte and whole-package limits still apply. The forecast
   uses an empty following release and reports provisional pack limits. Confirm
   sizes on the cold packs. Below 10% or ten typical additions, plan capacity.
   Below 5% or two additions, report the shortfall in the preparation PR and
   seek a separate compatibility decision before changing delivery or byte caps.
   The 1.18–1.27 sample adds about 2025 compressed bytes per median release.
   Before the bump, the preflight refuses an upgrade page above
   `pack.upgrade.maxPageBytes` in core's `release-gates.json`, or one that would take
   the committed versioned pages over the `pack.upgrade` class caps. Prepare the next set version, above every version npm holds, with
   `npm run release:bump -- --set <version>` in a reviewed ordinary PR, either
   separate preparation or an explicitly approved bounded implementation-and-set-bump
   contribution. It sets
   every publishable package and every exact internal pin on one, and opens each
   changelog's version section below a fresh Unreleased heading. It assembles the
   legacy body first, then validated package fragments in byte order of path,
   and deletes only consumed fragments after successful planning and writes,
   then stages those deletions and the documentation writes described below so
   preparation can read the Git inventory. It stages no other changes;
   historical sections stay byte-identical. The bump assembles
   `packages/core/docs/guide/upgrade/v<major>-<minor>-<patch>.md` from the consumed
   fragments and API diff. Each API report section gives the count of added
   declarations with the report path and lists removed and changed declarations
   individually. The maintainer's agent edits that page and the listed guide pages in
   the same PR. The bump also re-pins the guide's repository links and refreshes
   its generated regions, and re-pins released repository links in each publishable
   package's `AGENTS.md` and `README.md`. If no core release tag is an ancestor of HEAD, the listing
   and page say that the previous release could not be determined. Each packed package
   CHANGELOG keeps the current release and the two previous ones; older sections
   move verbatim to its non-packed `CHANGELOG-HISTORY.md`. Add notable-change notes under
   `packages/<package>/changes/`, with no per-file catalogue rows. A version bump
   by itself publishes nothing. Refresh the source contract's digests at release
   prep only with `node --experimental-strip-types scripts/source-release-preparation.ts --write`
   and verify with `--check`; ordinary PR/main/group policy and inventory checks
   compute live bindings and allow a stale committed snapshot while still
   validating structure, authored fields and derivation. Useful migration notes may move from Unreleased
   to the unique candidate-version section only for a real coherent new set;
   unchanged-version historical notes cannot cover an API change. In the same
   preparation PR, after every managed starter change, add the `sourceOnly` row
   `release-inputs/openlup-core-v<version>/snapshot.json` to
   `examples/neutral-store/ownership.json` and commit. Then produce the starter
   snapshot that the set dispatch's preflight compares, as the
   [starter carrier channel](DISTRIBUTION_EVIDENCE.md#released-starter-inputs)
   describes. From the clean committed head, pack the set into an empty
   `<packs>` directory outside the checkout, run the candidate qualification
   with `<commit>` set to the full head SHA and `<receipt>` a path outside the
   checkout and `<packs>`, and copy the snapshot it keeps:

   ```sh
   npm run packages:check -- --cold --out <packs> --release-set <version>
   node --experimental-strip-types scripts/packages/exact-set-qualification.mjs openlup-core-v<version> <commit> <receipt> --candidate <packs>/packages-manifest.json
   mkdir -p examples/neutral-store/release-inputs/openlup-core-v<version>
   cp <receipt>.snapshot.json examples/neutral-store/release-inputs/openlup-core-v<version>/snapshot.json
   ```

   The qualification extracts the target as a candidate without provider
   qualification, as the preflight does. It refuses with
   `starter_carrier_snapshot_missing`, or `starter_snapshot_differs` for a stale
   snapshot, and keeps its extraction's snapshot at `<receipt>.snapshot.json`.
   It needs the Node version in `.nvmrc` and the npm version in the
   `packageManager` field, which the script requires exactly, and read access to
   the npm registry for third-party dependencies; it publishes nothing. Commit
   the copied snapshot only after verifying that it came from this extraction.
   Run the following in order on the preparation branch. Commit the generated
   changes with the snapshot, check for unchanged historical pins, then repeat
   the checks and cold qualification on the final clean head and integration.

   ```sh
   node scripts/packages/starter-carrier-digests.mjs
   node scripts/generate-outcome-projection-cli.ts --write
   node scripts/source-release-preparation.ts --write
   node scripts/packages/starter-carrier-digests.mjs --check
   node scripts/generate-outcome-projection-cli.ts --check
   node scripts/source-release-preparation.ts --check
   node scripts/packages/starter-carrier.ts check-tagged
   node scripts/packages/starter-carrier.ts verify-committed
   ```

   Never use a bootstrap refusal as passing proof or edit a frozen set.
   Against a current snapshot, the same command continues into the adjacent
   upgrade proof instead. Every set needs a snapshot, patches included. Recheck
   the registry version before dispatch; a conflict requires a reviewed repair.

   Keep the queue open. Start in an isolated worktree with a recorded base
   and previous complete set. Before queue admission compare the reviewed
   preparation tree with the prospective integration tree. Reconcile every
   intervening change from the previous set through this cut, including SemVer,
   inventory and pins, fragments and legacy notes, API, migrations, docs,
   source and starter. Regenerate on a clean updated base when necessary.
   Preserve parallel contributions and consume each fragment once. Never bump
   an already prepared version again. Refresh affected review and proofs.
   Repair or withdraw only the preparation PR. After two attempts lost solely
   to moving main, record the changed inputs and reassess preparation in isolation.

2. Select the exact reviewed main commit that carries the version and check its
   six mechanical contexts, then run `packages:check` with
   `--cold --out <outside-checkout-directory> --release-set <version>`.
   Resolve C from the preparation PR merge result. Check first-parent membership,
   the actual landed tree and delta against the reviewed integration again.
   Unaccounted changes, including batched merges, require a reviewed forward
   correction before selection. Reconcile consumed fragments and version again.
   Obtain renewed acceptance for material changes. Record C as pending until
   its own checks pass. Never substitute PR, merge-group or later main results.

   In a clean detached checkout of C repeat the cold pack and candidate
   qualification above. Keep one reviewed record directory outside the checkout
   with `notes.md`, `packs/packages-manifest.json` and its tarballs,
   the adjacent upgrade receipt `qualification.json` and `candidate.json` shaped as follows.
   Use the documented `--candidate <packs>/packages-manifest.json` command.
   If a separate schema proof is included, it must pass for the same adjacent
   pair, including package digests.
   Replace placeholders and include every publishable name at C.

   ```json
   {
     "preparationPR": 123,
     "previousTag": "openlup-core-v1.2.0",
     "target": "<full integration SHA>",
     "version": "1.3.0",
     "notesSha256": "<SHA-256 of notes.md>",
     "packages": { "@openlup/core": "<tarball SHA-256>" }
   }
   ```

   Review the record and notes together. Run
   `node --experimental-strip-types scripts/packages/package-release.ts candidate <record-directory>`.
   Capture stdout as dispatch JSON only on exit zero. The offline check binds
   local evidence. Separately verify PR identity, hosted checks, adoption proof,
   registry state and in-flight runs. Keep those links beside the record.
   After interruption use the same record in a fresh detached checkout with the previous tag fetched.
   A later main tip never changes the selected SHA.
3. With explicit authority, dispatch `publish-package.yml` from main with package
   `all`, the set version, the exact SHA and reviewed note bytes; the notes name
   the set's carrier directory,
   `examples/neutral-store/release-inputs/openlup-core-v<version>/`. Its unprivileged
   preflight refuses while any package release or publication is in flight, checks
   ancestry, contexts, a byte-identical fresh source snapshot at the exact Git
   target, the set version of every publishable package and, for a
   patch set, each unchanged API snapshot. It also refuses a guide
   `Requires starter` line above the set version or below the earliest starter
   up to it that holds the page's files, as a core-only dispatch does, and a
   published starter that such a line reaches but whose carrier was never
   committed. It cold-packs every package through
   the shared inventory-based prerequisite route. It scans the unpacked tarballs
   before the upgrade and logs their SHA-256 values for comparison with the
   tag builds. Before release planning, a set
   dispatch runs the adjacent starter upgrade against the retained, manifest-verified
   local tarballs and refuses a target whose committed starter snapshot is
   missing or differs from its candidate extraction. For both single packages and
   sets, preflight checks that the scanned manifest and tarballs are unchanged.
   It decides each package by its tag, release and npm state before protected
   `release` approval; dispatch itself is not approval. The release gate that
   decides ancestry, contexts and the tag's commit runs as it is at the dispatched
   main commit, never as the target's copy. A single package name still releases
   that one package, from nothing only.
   Before approval compare the preflight summary for the current run and
   attempt with the reviewed record. Check package, version, target and notes
   SHA-256. Record the dispatched main SHA separately. Withhold approval on
   missing or conflicting evidence. If eligibility changes before any write,
   retire the candidate and review a successor as needed. Never transfer approval.
   Changes to the pack checker, npm audit helper or npm publisher checked by
   `release-gate.ts` can invalidate C even after the first tag. Observe every
   parallel leg through completion before deciding recovery. Reconcile actual
   states per package. An ineligible partial set goes to the maintainer.
   Never change the target on resume or move a tag. Compare each artifact
   with its own digest and use the set recovery rule for equivalent tar content
   across machines. Keep development moving throughout.
4. After one owner approval, the release job runs once per package to release:
   it repeats those checks without installing or packing, then the release App
   creates the annotated tag `openlup-<package>-v<version>` and draft, validates
   the same draft ID and publishes the immutable release. Verify each completed
   release's exact note bytes, identity and GitHub attestation.
   The release job tries attestation verification up to three times, ten seconds
   apart, and fails if all three attempts fail.
5. The App event starts package packing and independent release/tag checks.
   The same `packages:check --cold` route prepares the selected package's exact
   internal prerequisites from the inventory on a fresh runner; the checked
   output still contains only the tag's package. Cold preparation refuses
   tracked output, symlinks, unsupported layouts or dependency/build failures
   rather than using residue.
   The `npm-stage` job verifies the tarball digest, re-reads npm and publishes with OIDC
   provenance under `latest`. There is no second npm reviewer in the configured direct
   publishing route. One package's releases and publications run one at a time.
6. Observe package-workflow success and verify the exact registry version,
   integrity and provenance before offering adoption. A release success alone
   cannot prove npm success.
7. After a successful first attempt, fetch the published tag and start in a
   clean contribution worktree at the current main commit. Run
   `node scripts/packages/starter-carrier.ts prepare-from-run <tag> <run-id>`.
   Use a trusted system installation of GitHub CLI in `/usr/bin` or
   `/usr/local/bin`, Homebrew in `/opt/homebrew/bin` on macOS, or
   `C:\Program Files\GitHub CLI` on Windows. Only GitHub CLI lookup ignores PATH.
   This downloads the registry tutorial receipt and carrier from the same
   run, checks the tag commit and generates the pair and inventories locally.
   It leaves existing identical inputs untouched. Reconcile any existing
   contribution for this tag and commit before opening a PR. Keep full CI
   for both generated and mixed changes. No check is waived by the generator.
   To generate the whole follow-up after the automatic first attempt, use
   `node scripts/packages/starter-carrier.ts prepare-follow-up <tag> <run-id>`
   instead of `prepare-from-run`. This requires the published image and
   evidence receipts, the tagged guide and the pending snapshot on main.
   It adds the derived source contract and updates README, roadmap and
   distribution evidence. For a reviewed description, include a section
   `## Release summary` in the upgrade guide during preparation. Use one
   plain paragraph starting with an uppercase letter and ending with a period,
   3–321 characters, with ASCII letters, numbers, spaces, commas, periods,
   apostrophes, parentheses and hyphens. Without it the update describes
   the retained files. Verify current npm tags and published pages separately.
   In another clean worktree on current main with the proposed commit fetched,
   run `node scripts/packages/starter-carrier.ts shadow-follow-up <tag> <run-id> <base-sha> <head-sha>`
   to compare all eight files. A match is diagnostic only. On any mismatch
   investigate the difference. Invalid receipts block the claim even with
   green CI.

   A rerun needs manual artifact provenance verification because names can
   refer to different attempts. As a fallback after verifying the attempt,
   download `starter-inputs-patch` from the same run and apply it with `git apply` in a fresh contribution worktree
   based on `main`. The patch contains the original manifest and lock plus
   both inventory updates. If the branch has moved and the patch no longer
   applies, or if you ran qualification manually, use the original
   `starter-carrier` artifact and run
   `node --experimental-strip-types scripts/packages/starter-carrier.ts prepare-release-inputs <artifact-directory>/<tag>`
   with the published tag fetched. Submit the files in an ordinary PR with
   the hosted extraction proof. Link the input commit from a later upgrade
   page once the pair lands.

After a successful core publication, the separate
[Guide tutorial against the npm registry](../../.github/workflows/registry-tutorial.yml)
workflow runs trusted default-branch code after checking the release tag's
commit against the completed publication run. A maintainer may also dispatch
it from the default branch for an existing core release tag. The tutorial
reads the tagged page and waits up to thirty minutes for the matching npm set;
automatic runs also require core's `latest` to match.
Each pass checks up to three packages concurrently and requires all predicates
to hold in that pass. Read `npmVisibility` log rows by package and probe.
The first success and last preceding failure bound observed visibility.
Automatic runs also report Outbox and Platform tags from the same metadata.
Only Core's tag gates this tutorial. Verify all current tags independently
before announcing the current set. Historical dispatch skips tag observations.
Times start at polling. Join publisher completion timestamps separately when
available. The same runner warms the pinned PostgreSQL image in parallel
and checks its digest again before starting the service. Compare the
`registrySetup` durations for overlap. A failed warmup still requires the
normal pinned pull. Never start the consumer from a partial response.
For starter timing, compare `starterResources` samples around each npm test
with its role in the command timing log. CPU, throttling and I/O counters
include sibling work in the runner cgroup. The memory peak is cumulative.
Missing counters are null. In an isolated installed copy, set `REPO` to the
absolute path of this checkout. Add a second reporter for per-file timing.

```sh
profile=$(mktemp)
npm test -- --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter="$REPO/scripts/packages/starter-source-tests.mjs" \
  --test-reporter-destination="$profile"
```

The profile and failure summaries use SHA-256 of the test basename
without a newline. A null profile ID denotes the aggregate. Failure IDs
may be missing if the runner gave no file location. Compare like toolchains,
cache conditions and worker counts. These logs do not establish qualification.

The tutorial is blocking
after two green release runs: a failure fails its own workflow run and reports
to the maintainer; a propagation timeout warns and defers the tutorial. It runs
after publication and cannot affect it. The separate `exact-set-qualification`
job reads the tagged starter as data, verifies and tests the exact locked npm
set, and retains a blocking qualification result and a 90-day receipt. Both
jobs have `contents: read`; qualification also has `packages: read` for the
pinned PostgreSQL mirror. See the
[qualification owner](DISTRIBUTION_EVIDENCE.md#exact-published-set-qualification)
for trust, evidence and support limits. This workflow adds no required PR
check, does not hold publication open and does not delay the next dispatch.

On 2026-11-15, `@openlup/platform@0.43.0` became visible on npm about 12.5 minutes
after its publish was accepted, exceeding the former ten-minute wait in
[the automatic qualification run](https://github.com/openlup/openlup/actions/runs/43691774952).

The packed-candidate tutorial in `install-packages` is blocking because its
condition of two green merge-group runs on main has been met.

On partial release or package failure, stop for maintainer recovery. Do not
retag, rewrite an immutable release or republish a version. A failed publish job
may be rerun: it re-reads npm and refuses once npm holds that version or a later
one, so `latest` never moves backwards; otherwise correct forward with a new
version. Dispatching the set again resumes it: it skips a package npm holds with
the same tarball and reviewed notes, leaves a package whose release exists with
those notes but npm lacks the
version to that rerun, releases the rest, and stops on any other state. No step deploys production or changes an adopter's dependency pin.

Release snapshot freshness is checked again in protected package prepare/plan
and tag publication, including rerun/resume, without rewriting the target.
A source change to a bound input after preparation refuses until refreshed in a
reviewed preparation change; other source bytes and modes remain Git-bound.
The source-preview descendant check retains its strict snapshot equality.

### Core release preparation

The prepared `1.0.0` set begins the stable compatibility line and adds experimental
exact catalogue quantities, pricing helpers and registry observations, installed
lookup improvements and offline catalogue guidance. Its reader guide covers
Platform's nine native forwards at slots 142–150, explicit migration/backfill
steps, the experimental base-price writer and code-rollback limits. Upgrade the complete set together and read
[the set notes](../../packages/core/CHANGELOG-HISTORY.md#100); Core introduces no schema migration.
Size comparison uses the published `0.43.0` tarball; releases before `0.42.0`
remain in the source-only `CHANGELOG-HISTORY.md`. Preparation establishes no
npm publication or exact-set qualification.

The set requires Zod `^4.6.6` for GHSA-mrhx-c7xc-m3w5.
Oversized constrained collections fail before per-element errors accumulate;
bounded valid inputs and public exports are preserved. Both dependency locks
select the fixed runtime. The build uses the existing development-only Node
types for Zod's standard `URL` declaration; Core adds no runtime Node import.

### Outbox release preparation

The reviewed release workflow owns provenance-backed publication; direct directory publishing refuses. New API and shipped SQL require the next minor set.

The prepared `1.0.0` set declares Outbox's stable runtime subpaths and testing
exclusion, with unchanged runtime, exports and SQL, and an exact
`@openlup/core@1.0.0` peer. Upgrade the complete set together; no Outbox schema
migration is introduced. Read [1.0.0 notes](../../packages/outbox/CHANGELOG-HISTORY.md#100).
Releases before `0.42.0` are retained in the source-only `CHANGELOG-HISTORY.md`.
Size comparison uses the published `0.43.0` tarball; preparation grants no
publication or installation proof.

## Cutting an optional source preview

After preview 11, a source preview is an optional source snapshot with no package. The
[versioning policy](../../.github/VERSIONING_AND_EOL.md#one-click-source-preview-workflow)
owns its permissions, setup, refusals and recovery.

1. Verify the previous preview's attestation. Release prepare checks the next
   ordinal, absent tag, ancestry, removal markers, immutable migration history,
   admitted forwards, exact publication catalogue and source contract.
2. With explicit authority, dispatch the source workflow from main with the
   exact SHA, ordinal and reviewed note bytes. Its unprivileged preflight checks
   ancestry and contexts before protected `release` approval.
3. After owner approval, the release App creates the annotated tag and draft,
   validates the same draft ID and publishes the immutable prerelease. Verify
   the completed release's exact note bytes, identity and GitHub attestation.
   The package workflow skips a preview, so no package is published.

## Qualify a provider test account from source

The qualification command requires a candidate extraction with the optional
provider profile, Node 24.24.0, npm 11.21.3, and the 1Password CLI (`op` on your
PATH). Install the source checkout's dependencies with `npm ci`, then create and
install the candidate extraction:

```sh
candidate_dir="$(mktemp -d "${TMPDIR:-/tmp}/provider-qualify-XXXXXX")"
revision="$(git rev-parse HEAD)"
version="$(node -p "require('./packages/core/package.json').version")"
npm --prefix . run packages:check -- --out "$candidate_dir/packs" --release-set "$version"
manifest="$candidate_dir/packs/packages-manifest.json"

node --experimental-strip-types --input-type=module --eval "$(cat <<'NODE'
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCurrentPackManifest } from './scripts/packages/pack-manifest-input.ts';

const [candidate, revision, manifest] = process.argv.slice(1);
const packs = readCurrentPackManifest(process.cwd(), manifest, revision);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const { providerQualification, ...app } = read('examples/neutral-store/package.json');
Object.assign(app.dependencies, providerQualification.dependencies);
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
for (const section of sections) {
  for (const name of Object.keys(app[section] ?? {})) {
    if (packs.has(name)) app[section][name] = 'file:' + packs.get(name).path;
  }
}
const input = join(candidate, 'input');
mkdirSync(input);
writeFileSync(join(input, 'package.json'), JSON.stringify(app));
execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--fund=false'],
  { cwd: input, stdio: 'inherit' });
const path = join(input, 'package-lock.json'), lock = read(path);
for (const section of sections) {
  for (const name of Object.keys(lock.packages[''][section] ?? {})) {
    if (packs.has(name)) lock.packages[''][section][name] = packs.get(name).version;
  }
}
for (const [name, pack] of packs) lock.packages['node_modules/' + name].resolved = 'file:' + pack.path;
writeFileSync(path, JSON.stringify(lock, null, 2) + '\n');
NODE
)" "$candidate_dir" "$revision" "$manifest"

node examples/neutral-store/extract.mjs "$candidate_dir/application" \
  --mode candidate --set-version "$version" --source-revision "$revision" \
  --manifest "$manifest" --lockfile "$candidate_dir/input/package-lock.json" \
  --provider-qualification enabled
cd "$candidate_dir/application"
npm ci
```

Keep the candidate's `packs` directory available for `npm ci`. The generated
opt-in lock is at `$candidate_dir/input/package-lock.json`.

In an interactive terminal inside `$candidate_dir/application`, configure the
named variable with a private 1Password reference for the test account's secret
key. Set `ACCOUNT_ID` to the expected test account ID and `KEY_ENV` to the
variable's name, then run the extracted application's `provider:qualify` script:

```sh
node --experimental-strip-types host/provider-qualification.ts --run --test-mode --account "$ACCOUNT_ID" --key-env "$KEY_ENV"
```

Open the local link when prompted and complete the provider challenge within
five minutes. This command qualifies card behavior using synthetic test objects
and writes a transcript with hashed identifiers (`tax: not_run`). If a write has
an unknown outcome, reconcile it with the original operation in the bound test
account before re-running qualification.

## Contributor candidates

A candidate extraction retains local package-archive pins. Only for that mode,
set `CORE_ARCHIVE`, `OUTBOX_ARCHIVE` and `PLATFORM_ARCHIVE` to the full paths of
the selected candidate archives, then run `./lifecycle candidate "$CORE_ARCHIVE"
"$OUTBOX_ARCHIVE" "$PLATFORM_ARCHIVE"` followed by `npm ci`. Import checks
package names, equal versions and digests; never silently substitute candidate
artifacts for a released set or rewrite a released lock.

## Documentation and distribution boundary

This guide and repo-level workflow/agent/Sonar configuration are public repository
material; they are not included by core's npm file allowlist. Core ships its own
source/build output and selected package documents, including CONTRIBUTING,
SECURITY and release-gates metadata. Installing core does not run Sonar or adopt
this repository's PR workflow. See the [package file list](../../packages/core/package.json).

The [platform index](README.md) routes readers here. Detailed contributor commands
remain in CONTRIBUTING, release rules in VERSIONING_AND_EOL, delivery and review in [Deliver a change](../../CONTRIBUTING.md#deliver-a-change), and documentation upkeep in [DOCUMENTATION](DOCUMENTATION.md).
Update this overview with the behavior it explains, regenerate navigation through
`npm run oss:published-tree -- --policy --docs-update`, as described in [Documentation maintenance](DOCUMENTATION.md#navigation-and-source-map).

## Core local verification from source

See [the package contribution guide](../../packages/core/CONTRIBUTING.md) for source checks; the npm tarball omits development scripts and tests.

```sh
npm ci
npm --workspace @openlup/core run ci
```

Focused proofs are `npm --workspace @openlup/core run api:check`, `npm --workspace @openlup/core run release:check`, and `npm --workspace @openlup/core run test:consumer`. The root test script skips this suite.
The shared repository gate runs this package's API check before expensive proofs, then `ci:required` retains the mechanical obligations once through `release:admission`. That mode skips only the absolute live dependency audit; repository admission checks newly selected vulnerable production dependencies against the base instead. Unchanged inherited advisories remain alerts. `release:check`, standalone `ci` and publication packs retain the full audit. The standalone `ci` command keeps its API check for manual package verification.

In the monorepo, required CI supplies `OPENLUP_PACK_MANIFEST` and `OPENLUP_PACK_COMMIT` together to the same consumer. It verifies the complete publishable set and both tarball digests, then uses the named core artifact without rebuilding or repacking it. A missing or damaged supplied input refuses; it never falls back to a source-directory install. The consumer still audits the packed files, imports every public code export, checks NodeNext and Bundler types, and builds with Vite. It installs Zod from a separately packed locked runtime input and uses explicitly located host TypeScript/Vite tools. The isolated consumer records the core artifact hashes and rejects package symlinks or ancestor module-resolution overrides. Without either supplied input, the manual source command retains its own build and pack.

`npm --workspace @openlup/core run docs:check` requires relative links in shipped non-README Markdown to resolve to files actually packed in the tarball; a target present only in source refuses. Publishable `README.md` files must stay within 48 KiB (49,152 bytes) and use tag-pinned GitHub URLs or in-page anchors rather than bare relative links. Ambiguous destinations refuse explicitly: use literal punctuation or percent-encoded filenames, with ASCII whitespace before an optional title. Raw ampersands, angle characters and Unicode whitespace in local destinations require a canonical rewrite rather than passing an incomplete link check. `docs:check` also type-checks TypeScript examples in `README.md` and `AGENTS.md` against the built package, holds `AGENTS.md` to a size cap, and checks the reader guide under `docs/guide/` if it exists; a guide without a detected source repository root refuses. `npm --workspace @openlup/core run docs:check -- --write` refreshes generated regions in `README.md`, `AGENTS.md` and the guide.

The [repository neutrality checks](../../CONTRIBUTING.md#contribution-checks) reuse the source scanner through `packages/core/scripts/neutrality-tree-counts.ts`. This process interface reads JSON containing source paths, contents and a policy from standard input, then emits finding counts for each path. Shell sources retain the scanner's existing shell handling. The interface adds no package export and changes no matcher or kernel behavior.

Repository lint keeps `@openlup/core` production source independent of configured provider SDKs and explicit industry contract names. Adopter adapters compose providers; generic ports can forward opaque extension data. See the [syntax scope and exceptions](../../CONTRIBUTING.md#contribution-checks).

The repository checker also calls the UI neutrality counting process with `--counts-json` to count its existing patterns over the supplied sources. Running that checker without arguments still scans the UI source directory and refuses any forbidden hit. Published Tree CI runs the repository ratchet in required `self-check` and its CLI refusal tests in required root `test`. `@openlup/core`'s independent proof belongs to `install-proof`; see [repository testing](../../CONTRIBUTING.md#test-scope-and-diagnostics).

The monorepo's package artifact checker enforces each publishable package's `release-gates.json` caps and packed content allowlist. Only `--release-set <version>` checks compressed growth against the last released baseline, with explanations in the new set's changelog section and release body. See the [package artifact policy](../../.github/VERSIONING_AND_EOL.md#package-artifact-limits) for measured sizes, current caps and refusal remedies. Artifact checks require a clean package directory; `--manifest-only` supplies no artifact evidence.

## Core agent context internals

`openlup-context` searches core's installed reader guide under `docs/guide/`, package `AGENTS.md`, `README.md`, declarations and exports, and `CHANGELOG.md` for upgrade questions. It returns file-and-line citations offline. Add `--code` for a bounded local application source scan, or `--package-code` to inspect the installed packages' `src/` files. Both scans are opt-in and may be incomplete. A verified exact symbol uses the public export declarations without an additional broad declaration scan. An exact contained installed source path can be read directly with `--package-code`.

Use concise English queries for discovery, one per affected contract when possible. The ranker weights current guide headings, paths and term frequency. It demotes versioned notes for general queries and prioritizes the best section per guide file, keeping a second section when it adds context within the result limit. Explicit version and API report queries retain detailed results. With package code enabled, selected guide sections can also surface up to two same-version links to installed package source. These links require an existing contained `src/` file in the selected set. In a checkout, use [the source map](SOURCE_MAP.md) and scoped `rg` to follow the exact symbol into callers, SQL and repository tests. The installed reader does not open checkout tests.

Add `--json` for structured results, including a `scans` array for executed declaration, application and package-source scans. Each summary reports its scope, package when applicable, budget-consuming `scannedFiles`, `fileLimit` and conservative `limitReached` flag. The flag is true even when the count exactly equals the limit; it does not prove another file exists. A false flag does not prove exhaustive coverage: filters and other bounds still apply. An exact package-source path consumes budget even when its contents are not read. Text output notices reached limits, including when there are no hits. The top-eight result cap is separate from these scan limits. It never downloads packages or starts a service. Its Node-only launcher is isolated from the I/O-free kernel exports and adds no runtime dependency.

Nested Markdown headings return separate spans. Read the installed package version and cited source before changing a contract; a result locates evidence and grants no application policy or execution authority. A declaration hit is a textual occurrence with an unverified public import; it may be internal, imported, aliased, type-only or ambiguous. Read the installed manifest's exports and that version's examples to establish the public specifier and type/value usage; a declaration path is not a legal deep-import recipe.

An export hit for a symbol, such as `@openlup/core/pricing (symbolName)`, carries `maturity` in `--json` output and in the MCP tool's structured hits, and the text output ends it with `; maturity <value>`. The value is `experimental` when the declaration, or the re-export statement that exports it, is tagged `@experimental`, unless the declaration carries a tag of its own; otherwise it is the subpath's maturity from `release-gates.json` (`stable`, `experimental` or `testing`). `@deprecated` adds `deprecated: true`. Tags are read as the TypeScript compiler reads the doc comment before a declaration; a tag on a member does not count. `maturity` is absent when the declaration is not found inside the installed package, for example a re-export from another `@openlup` package, or when no subpath maturity is known and no `@experimental` tag applies. In either case, read the declaration. A one-line `/** ... */ export declare ...`, a declaration that follows a comment on its line, and a later declarator of `export declare const A: T, B: U` yield an export hit only when a named re-export reaches them, in any scanned declaration file including the entry file.

Run from the selected application's `package.json` directory. Lookup selects its reachable declared OpenLup dependencies plus required Core through Node's normal `node_modules` resolution, including npm workspace hoisting and linked package roots. It does not select another application's undeclared packages. Without an application manifest, local `node_modules/@openlup` installations remain usable. Node package self-references from a checkout are refused: source bytes are not installed dependency evidence. Run from an adopter application root. Uninstalled non-Core declarations are skipped; lookup does not validate a complete application installation. Selected versions must agree with each other and with their entries in the application's owning `package-lock.json`, when present. Layouts without Node-resolvable `node_modules` packages are unsupported. `--code` always scans only the current application directory; hoisting does not widen that source boundary.

When npm hoists Core, resolve its installed manifest and declared executable from the application root, then invoke it directly with Node:

```sh
OPENLUP_CONTEXT_BIN="$(node --input-type=module -e '
import { findPackageJSON } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
const manifest = findPackageJSON("@openlup/core", `${process.cwd()}/package.json`);
const bin = JSON.parse(readFileSync(manifest, "utf8")).bin["openlup-context"];
console.log(resolve(dirname(manifest), bin));
')" && node "$OPENLUP_CONTEXT_BIN" search "subscription renewal"
```

This reads installed metadata only, requires no public `package.json` export, and uses neither a registry nor an npm command cache. Core must already be installed.

Over MCP stdio (`openlup-context mcp`), `search_openlup_context` returns structured results (`includeApplicationCode` and `includePackageCode` opt into the same bounded scans as the CLI flags), and `read_openlup_file` accepts only ordinary selected installed `node_modules/@openlup/<name>/` files up to 200,000 bytes, including the exact prefix returned by search, including a hoisted or sibling installation. Symlinked package roots are supported; file realpaths must stay inside the resolved package root. Read refuses other traversal and never fetches release-tag source URLs. These checks guard against wrong paths and links present when the file is read; they do not defend against a process that rewrites `node_modules` during the read, which can already change the code the application runs. Read repository-only sources and application source hits with your client's own file tool. Search tasks are limited to 1,000 characters, and each incoming message line to 1 MiB. Oversized messages receive one error and are discarded through the next newline; the server continues serving. End stdin to stop the process.

## Repository context search

Run the bundled executable from its OpenLup source checkout.

Git is selected from absolute directories in `PATH`, in order. Relative and
empty entries are skipped. When `PATH` is unset on Unix, the lookup checks
`/usr/bin` and `/bin`. If lookup cannot find Git, add the absolute directory
containing the executable to `PATH`.

```sh
node packages/core/src/openlup-context.js repo search "late delivery extends next cycle" --json
node packages/core/src/openlup-context.js repo search nextRetryAttemptAt
node packages/core/src/openlup-context.js repo status --directory db/platform --json
```

Search returns the selected root, revision, effective mode and relative file-and-line spans. Literal paths and recognizable identifiers use exact matching. Prose uses BM25 and prioritizes active source, tests and guidance over generated copies and historical material. An exact repository occurrence supplies evidence to open in your workspace. Verify exports in the applicable installed package when working on an adoption task.

Build Core with `npm run build -w @openlup/core`, then use `node packages/core/src/openlup-context.js repo mcp` to launch a checkout-bound stdio server with `search_openlup_repository`. An explicit `--root <dir>` can select a linked worktree of the tool checkout. Open citations with the workspace reader and recheck them before editing.

Contributor lookup uses the selected checkout's Git inventory and current working bytes. A newly staged module is searchable without registering a directory or extension. Ordinary UTF-8 text gets bounded spans, including the tail of each eligible file. Markdown headings start new spans. Binary files, symlinks, submodules, Git LFS pointers, oversized files and excluded credential paths have inventory entries without indexed text. Empty files have no text spans. A working-tree deletion removes the old text from results. By default lookup includes tracked paths; the working-files option includes nonignored untracked text for local lexical lookup. The entire requested inventory is refused if Git reports a filename with invalid UTF-8 bytes. Rename the path to valid UTF-8 or remove it from the selected inventory before retrying.

Start with lexical search for descriptive queries. If the results lack evidence, try the experimental hybrid mode with a prepared local cache. Literal paths and recognizable identifiers still use exact matching.

```sh
node packages/core/src/openlup-context.js repo prepare
node packages/core/src/openlup-context.js repo search "replacement shipment still in transit" --hybrid --json
```

Preparation verifies the pinned MIT-licensed Potion tokenizer and weights and builds a disposable cache in the selected worktree's Git metadata. Supply `--assets-dir <dir>` with the verified `tokenizer.json` and `model.safetensors` for offline preparation. [Pinned Potion model](https://huggingface.co/minishlab/potion-base-8M/tree/bf8b056651a2c21b8d2565580b8569da283cab23). An explicit hybrid search uses current lexical spans while a prepared index catches up. The MCP session can refresh changed spans in memory on hybrid requests. Search and MCP never fetch a model. Missing or invalid assets leave lexical search available. Use `repo status --json` to see separate lexical and vector coverage, pending spans and fallback reasons. Set `hybrid` to `true` for the experimental MCP arm.

Published Tree CI runs `node scripts/agent-context/repo-inventory-check.mjs` in the required `self-check` job. It compares coverage with an independent Git path listing, refuses invalid UTF-8 filenames and verifies that excluded paths and bytes supply no text spans. It checks each eligible span against its cited working file and verifies that spans stay within 36 lines and cover the file through its last line. The job runs for ready public pull requests even when their only changed source is in a new directory. It needs Git and Node.

## Outbox disposable PostgreSQL consumer proof

From an OpenLup task checkout, the packed proof accepts an explicit disposable loopback PostgreSQL database and a verified cold-set manifest:

```sh
node --experimental-strip-types scripts/packages/outbox-consumer-proof.ts \
  postgresql://postgres@127.0.0.1:5432/openlup_outbox_proof \
  .context/scratch/outbox-packed-proof \
  --manifest "$OPENLUP_PACK_MANIFEST" --expected-commit "$OPENLUP_PACK_COMMIT"
```

Supply both manifest inputs together. The runner verifies the exact publishable inventory, versions, commit and tarball digests before installation; missing or damaged input refuses without repacking. It installs only Core and Outbox, the packages imported by this reference composition; unrelated modules have their own consumers. It installs outside checkout ancestry with scripts disabled, records consumed artifacts and installed identities in task scratch, injects only the host PostgreSQL test driver and compiles the actual reference composition. Omitting both inputs retains manual packing of already-built packages. The caller owns the disposable database; the proof closes its pools and removes its temporary consumer on success or failure. Required CI and its local runner provide an owned PostgreSQL 17 instance and an enclosing deadline.

For the local required route, run `node --experimental-strip-types scripts/packages/outbox-disposable-postgres.ts --manifest <manifest-path> --expected-commit <full-sha>`. It owns a fresh pinned PostgreSQL 17 container, loopback port, database and cleanup; it refuses invalid artifacts before starting the service. The CI form receives the exact pinned container ID and mapped port from the explicit CI startup step, creates only this proof's UUID-named database and drops it afterward, including when the CREATE response is lost. The manual proof above retains its fixed disposable database name; the owned route uses `openlup_outbox_proof_<32 lowercase UUID hex digits>`. Neither form adopts an ambient service. Before creating a local container, the owner resolves the CI image inventory's exact PostgreSQL pin through the shared mirror-first pull helper, verifies its RepoDigest and starts the returned local reference with `--pull=never`. Containers supplied by that step retain the exact container ID, running state and mapped-port checks; only the canonical or configured pinned image references with a matching local RepoDigest are accepted. Image acquisition responds to cancellation before container creation. Local cleanup can recover the container by its known unique name if its creation response is lost, and requires the actual name, ID and owner label before removal. Startup is bounded at 30 seconds, packed child work at 180 seconds, and each Docker operation at 30 seconds; interruptions terminate the child process group before owned cleanup. Repeated signals forwarded by npm or the package wrapper remain handled until cleanup finishes. The actual proof owner also shields its bounded cleanup inspect, container removal and database DROP commands from verifier group signals. The owner stays in that group until those commands finish; their existing 30-second limits and all ownership checks remain. Local containers use one CPU and 512 MiB of memory. These are proof bounds, not package runtime settings.

Before SQL, the Outbox binding supplies its actual installed schema/probe/checker exports and reference input to the common repository test utility `scripts/packages/schema-budget-proof.mjs`. Future modules can reuse that utility with their own installed requirement and input callback; it carries no package registry or duplicate schema inventory. Its positive serial model uses 250 ms setup plus 100 ms per presence operation, so actual schema growth participates automatically. A single operation longer than the unchanged 3000 ms waiting deadline proves timeout refusal even if the adapter later batches reads. Completeness and overload cases follow the supplied schema's capabilities. Timer cleanup does not imply cancellation of pending driver work; the proof settles its owned fake queue before restoring real timers. The same real database then demonstrates absent table, column and function-overload observations. A single replay witness accepts a synthetic durable effect, loses acknowledgement, reclaims the same event through scheduled work after immediate work, refuses the formerly valid token and acknowledges the new claim. Multiple attempts with one application-owned deduped effect demonstrate at-least-once recovery for this synthetic example, not provider recovery or a universal exactly-once contract.

The same installed Core tarball also executes the additive grouped readiness catalog query in [the neutral grouped proof](../../packages/outbox/smoke/groupedSchemaProof.ts). Within a host-owned read-only repeatable-read transaction it compares grouped presence with every scalar probe, including the existing Outbox requirement, exact overloads, absent objects, dropped/system columns, views and sequences, quoted relation names, duplicate ordinals and an empty request. Independent catalog reads verify constraints, indexes, noninternal triggers, policies and function definitions. Fresh tables/partitions, identity/generated/default columns, RLS, ACL and function configuration/security/volatility exercise rich and empty shapes. The proof requires jsonb text rows, definition-string arrays, null empty aggregates, raw policy OIDs/command codes/booleans and exact parsed jsonb property/nested ordering. Parsed driver objects are refused. Invalid catalog resolution still propagates to the host. This reuses the existing pinned PostgreSQL service, artifact checks and cleanup; it adds no gate or host admission policy and does not prove effective authorization or SQL behavior.

The root companion tests prepare that verified local image in a separate 330-second hook before their interruption and lost-response deadlines begin. Their fixture containers use `--pull=never`, so those scenarios do not depend on a registry request. The tests also refuse an untrusted service image reference or wrong RepoDigest before SQL, leaving the supplied service running. The root companion tests retain real interruption and lost-response fixtures. Their owned JSON witness markers are written completely to a same-directory temporary file and then renamed into place, so readers never treat a newly created, partially written file as a ready observation. A plain Node process owns each fixture's service and launcher and stays in the root test process group until teardown finishes, even when Vitest's worker exits. Only the bounded Docker cleanup commands detach; their process-start window can still receive a group TERM. The companion fixture allows one recovery only for a child terminated by SIGTERM with no reported error, inside the original 10-second inspect or removal deadline. An interrupted removal is followed by actual Docker inspection: normal no-such-object refusal confirms absence, otherwise the same full ID, name and UUID label must still match before one removal retry. The recovery never resets its deadline, treats a signal as absence, or masks a timeout, nonzero result, wrong owner or second interruption. Cleanup recovers by the known unique name after a lost creation response. Root cancellation regressions interrupt actual Vitest workers after service creation and after detached proof readiness, and check resource termination before releasing their own test lock. They create no verification stamp or shared verifier lock. Separate teardown regressions cancel the actual npm/launcher route during each cleanup operation and assert that its container or UUID database is removed while an unrelated supplied-service database remains.

The standalone-driver fixtures run builtin-only proof stubs or stop before the packed consumer starts, so they need no Zod directory copy. Artifact-set and digest refusals remain in [the manifest-input tests](../../scripts/packages/pack-manifest-input.test.ts); installed missing-export refusal remains in [the required-package-gate tests](../../scripts/packages/required-package-gates.test.ts). The required cold package gate executes the actual installed reference proof, including the replay and token-fencing witness above. The root companion tests focus on cancellation, ownership and bounded cleanup without repeating that consumer proof against planted artifact or replay faults.

The root group-liveness fixture keeps polling after a signal-zero `EPERM`, which can occur for zombie-only groups on Darwin. Only `ESRCH` establishes group absence; the original cancellation deadline still applies.
