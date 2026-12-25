---
name: openlup-deliver
description: Use when writing, checking, or handing off a repository contribution from a task worktree through native review and landing.
---

# Deliver a change

1. Run `git status --short --branch` and `git merge-base HEAD origin/main` in
   the assigned worktree. Check [freshness and predecessors](../../../CONTRIBUTING.md#instruction-freshness-and-handoffs) at start and resume.
   When guidance changed, check the local CLI before using a new option.
   Preserve older gates, history and local edits. For a migration, check open PRs for slot collisions
   and run `npm run migration:sync -- --next-slot`. [Worktree and slot rules](../../../CONTRIBUTING.md#deliver-a-change) · [Slot planner](../../../docs/platform/contributing/delivery.md#derived-landing-carriers)
2. Match the existing record to impact. For a small edit without contract
   changes give the outcome, check and result. For behavior name the owner,
   affected cases and proof. Plan separate steps only for independent outcomes.
   SQL, control paths and money always need spec review before implementation.
   Retain risk and authority in the PR. Estimate size when it drives a split.
   Before prepare, check the [full production LOC count](../../../docs/platform/contributing/delivery.md#native-review-and-accountability).
   Simplify or split safely first. Preserve unrelated work outside the PR and
   remeasure the resulting diff. Above the cap, if splitting would break an invariant
   or scatter one inseparable change, use `--loc-override "<specific harm of splitting>"`
   under the root guide's delegation. Keep the measured count and reason in the PR.
   Count full SQL definitions in authored migrations. Keep native exclusions,
   including packaged SQL copies. For a warning alone, split or explain cohesion
   without an override. Convenience alone is insufficient.
   Use the applicable owner for a setting or an adopter-code contribution.
   For a renamed field or format, search tracked consumers for the old name
   and check the closest affected fixture. Choose proof by failure mode. Extend the owning test
   first; add another layer only for a failure the first cannot detect. A bug
   fix's witness fails on the base. If a failure could repeat a charge, refund,
   order, notice, stock or ledger effect, prove it at the owner that blocks the
   repeat: real PostgreSQL for durable state, counted calls at the external port.
   Reuse the owning fixture before adding a container, process, install, browser
   or network setup. A witness named in the criteria stays in required CI.
   [Choose a proof](../../../docs/platform/contributing/testing.md#choose-a-location-and-proof)
   [Specification](../../../docs/platform/contributing/delivery.md#write-a-change-specification) · [Add a setting](../../../CONTRIBUTING.md#add-a-setting) · [Contribute existing adopter code, then refactor](../../../CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor)
3. Before review, check the candidate against the task record.
   - Match each material criterion to its test, command or procedure.
   - Run `npm run test:hosted -- <test-files>` for root tests. Check that each
     changed branch has evidence, including refusal and replay where applicable.
     [Test scope](../../../CONTRIBUTING.md#test-scope-and-diagnostics)
   - Run `git diff --name-status <base>` after staging. Account for every new
     file in the relevant test runner, registries and publication catalogue.
     [Contribution checks](../../../CONTRIBUTING.md#contribution-checks) · [Test placement](../../../docs/platform/contributing/testing.md#choose-a-location-and-proof)
   - Where compatibility is at stake, compare main and candidate on affected
     default and unset paths, including bytes and ordering. Always do this for
     a budget redesign. Reconcile any size estimate with `git diff --numstat <base>`.
     [Parity and size](../../../docs/platform/contributing/delivery.md#changes-that-cross-a-contract-boundary)
4. Follow the root guide’s structural scan after edits and lint before commit.
   [Contribution checks](../../../CONTRIBUTING.md#contribution-checks)
5. Run `git commit --signoff`, then run `npm run preflight -- --affected` once
   on the final committed HEAD as the budget-capped blocking gate before push
   and prepare. Wait for its result before either step. Require exit zero or use the host-limit proof, act on `FAIL <check>`
   and its indented diagnostics, and explain each `WARN` in the task record:
   - **Budget-cap `WARN hosted tests`** is expected and passing (exit 0): copy
     the narrowed/deferred summary into the task record and push so hosted
     10-shard CI covers the remaining transitive files. **Never** run
     `--full-affected`, `npm run test:scoped`, bare `npm test`, or
     `verify-local.mjs` locally to turn a budget-cap `WARN` into `PASS`.
   - **Mandatory local real-PG witnesses:** if high-risk money, subscriptions,
     authorization, durable-state, or SQL/migration paths changed and
     auto-narrowing deferred their owning `tests/postgres/` witness, run that
     owning witness explicitly via `npm run test:hosted -- <witness>` and record
     it (auto-narrowing does not waive mandatory local real-PG proof). If
     `packages/core/src/` changed, run `npm --workspace @openlup/core run test:smoke`
     because `hosted tests` does not run `packages/core/test/`.
   - **Failure isolation & anti-loop:** on a cheap-check `FAIL`, fix and
     re-verify that check first. On a `hosted tests` `FAIL`, reproduce and fix
     **only** the failing file(s) with `npm run test:hosted -- <failing-files>`
     until green, then commit and run `preflight -- --affected` once on the new
     HEAD. Never rerun a heavy command back-to-back on the same commit.
   - **Host-limit proof:** if only host, Docker or time limits failed, follow
     [step 3](../../../CONTRIBUTING.md#deliver-a-change).
   - **Hard anomaly stop:** never raise command or resource-broker timeouts for
     a slow local run (>10–15 min is an anomaly to stop and diagnose). For SQL
     iteration, use `npm run sql:admit` + targeted `test:hosted` and run
     `npm run inventory:refresh` only once SQL stabilizes.
   - For `test removals`, name the surviving assertion's `file:line` or the
     retired criterion. If the removed item witnessed a money, subscription,
     authorization or durable-state rule, show that the named survivor fails on
     a deliberate local break. A skipped case is not evidence (check for skipped
     cases even inside a budget-cap `WARN`). Report the total and longest check
     from `preflight: wall time`.
   - Within submission authority, run
     `npm run pr:open -- create --title "$TITLE" --body-file "$TASK_RECORD"`
     (never pass `--ready` after already running preflight on this HEAD) to
     push and open a draft. Stop for draft-only work. Within Ready authority,
     promote it when review starts, or immediately for
     CI-only changes (reviewer floor zero), using:
     `npm run pr:open -- ready "$PR" --require-receipt`. Investigate a miss
     before rerunning. Use `--skip-preflight --reason` only for a host-limit
     proof's hosted run, or without receipts (e.g. stacks) with verified exit 0
     for the exact HEAD and base. Never override stale or changed inputs.
   [Delivery sequence](../../../CONTRIBUTING.md#deliver-a-change) · [Run and inspect](../../../docs/platform/contributing/testing.md#run-and-inspect) · [PR commands](../../../docs/platform/contributing/delivery.md#agent-coordination-harness) · [Ready options](../../../scripts/harness/pr-open.mjs)
6. Use the native review commands with the approved intent and confirmed reports.
   For shared criteria, use the approved public PR block with `prepare --criteria-from "$TASK_RECORD"`
   and omit inline criteria. Keep results outside. Changed criteria or risk need `--new` and full review.
   [Native review and accountability](../../../docs/platform/contributing/delivery.md#native-review-and-accountability)

   ```sh
   node scripts/agent-review-session.mjs prepare .context/scratch/agent-review/intent.json
   node scripts/agent-review-session.mjs status --explain
   node scripts/agent-review-session.mjs record .context/scratch/agent-review/report.json
   node scripts/agent-review-session.mjs verify
   node scripts/agent-review-session.mjs receipt "$PR"
   ```

   The receipt command prints locally. Publish the verified receipt only
   within the agreed delivery scope. Follow [Deliver a change](../../../CONTRIBUTING.md#deliver-a-change)
   through the authorized endpoint without repeating approval requests.

7. Record the whole assigned batch on one stable head before editing.
   Follow `status --explain` and the [repair rules](../../../CONTRIBUTING.md#deliver-a-change).
   Count distinct failed heads. Pause edits at the second and on material
   failure after regroup. Resolve missing evidence autonomously.
   Before assigning panels or escalating, check [bounded continuation](../../../docs/platform/contributing/delivery.md#bounded-continuation)
   for full review and duplicate findings. When offered and authorized,
   use `--progress` for fewer findings or independently challenge a different
   method and use `--rethink` when `rethinkEligible`. Recheck each successor.
   Record a fresh explicit continuing ruling with `--ongoing` only where supported.
   Never extend a one-shot ruling.
   Keep the same worktree and review history across [writer handoffs](../../../docs/platform/contributing/delivery.md#agent-coordination-harness).
8. Follow the [landing merge rule](../../../docs/platform/contributing/delivery.md#when-to-run-the-landing-helper).
   Use the verified receipt and queue steps within merge authority.
   [Merge queue](../../../docs/platform/contributing/delivery.md#merge-queue)
