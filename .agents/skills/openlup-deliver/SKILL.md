---
name: openlup-deliver
description: Use when writing, checking, or handing off a repository contribution from a task worktree through native review and landing.
---

# Deliver a change

1. Run `git status --short --branch` and `git merge-base HEAD origin/main` in
   the assigned worktree. For a migration, check open PRs for slot collisions
   and run `npm run migration:sync -- --next-slot`. [Worktree and slot rules](../../../CONTRIBUTING.md#deliver-a-change) · [Slot planner](../../../docs/platform/contributing/delivery.md#derived-landing-carriers)
2. Record the acceptance criteria, risk, size estimate and delivery authority.
   Use the applicable owner for a setting or an adopter-code contribution.
   Choose each proof from the failure it must detect. Extend the owning test
   first; add another layer only for a failure the first cannot detect. A bug
   fix's witness fails on the base. If a failure could repeat a charge, refund,
   order, notice, stock or ledger effect, prove it at the owner that blocks the
   repeat: real PostgreSQL for durable state, counted calls at the external port.
   Reuse the owning fixture before adding a container, process, install, browser
   or network setup. A witness named in the criteria stays in required CI.
   [Choose a proof](../../../docs/platform/contributing/testing.md#choose-a-location-and-proof)
   [Specification](../../../docs/platform/contributing/delivery.md#write-a-change-specification) · [Add a setting](../../../CONTRIBUTING.md#add-a-setting) · [Contribute existing adopter code, then refactor](../../../CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor)
3. Before review, check the candidate against the task record.
   - Map each case of the specification's matrices to the witness the specification names (a test, command or procedure).
   - Run `npm run test:hosted -- <test-files>` for root tests. Check that each
     changed branch has evidence, including refusal and replay where applicable.
     [Test scope](../../../CONTRIBUTING.md#test-scope-and-diagnostics)
   - Run `git diff --name-status <base>` after staging. Account for every new
     file in the relevant test runner, registries and publication catalogue.
     [Contribution checks](../../../CONTRIBUTING.md#contribution-checks) · [Test placement](../../../docs/platform/contributing/testing.md#choose-a-location-and-proof)
   - Run the same witnesses against main and the candidate for default and
     unset paths. Compare output bytes and ordering for unchanged behavior.
     Use `git diff --numstat <base>` to reconcile the actual size with the estimate.
     [Parity and size](../../../docs/platform/contributing/delivery.md#changes-that-cross-a-contract-boundary)
4. Run `npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression`
   after edits and `npm run lint` before committing.
   [Contribution checks](../../../CONTRIBUTING.md#contribution-checks)
5. Run `git commit --signoff`, then run `npm run preflight -- --affected` once
   on the final committed HEAD as the blocking gate before push and prepare.
   After a fix, rerun it once on the new HEAD. Require exit zero, act on
   `FAIL <check>` and its indented diagnostics, and explain each `WARN` in the
   task record. For `test removals`, name the surviving assertion's `file:line`
   or the retired criterion. If the item was the only witness of a money,
   subscription, authorization or durable-state rule, show that the survivor
   fails on a deliberate local break. A skipped case is not evidence.
   Report the total and longest check from `preflight: wall time`.
   Within submission authority, run
   `npm run pr:open -- create --title "$TITLE" --body-file "$TASK_RECORD"`
   to push and open a draft. Promote it when review starts, or immediately for CI-only changes (reviewer floor zero).
   Use `npm run pr:open -- ready "$PR" --skip-preflight --reason "Affected preflight passed on this HEAD"` after the gate passes on that same HEAD.
   [Delivery sequence](../../../CONTRIBUTING.md#deliver-a-change) · [Run and inspect](../../../docs/platform/contributing/testing.md#run-and-inspect) · [PR commands](../../../docs/platform/contributing/delivery.md#agent-coordination-harness) · [Ready options](../../../scripts/harness/pr-open.mjs)
6. Use the native review commands with the approved intent and confirmed reports.
   [Native review and accountability](../../../docs/platform/contributing/delivery.md#native-review-and-accountability)

   ```sh
   node scripts/agent-review-session.mjs prepare .context/scratch/agent-review/intent.json
   node scripts/agent-review-session.mjs status --explain
   node scripts/agent-review-session.mjs record .context/scratch/agent-review/report.json
   node scripts/agent-review-session.mjs verify
   node scripts/agent-review-session.mjs receipt "$PR"
   ```

7. Record each FAIL. Start each repair round in a fresh writer session with
   the open finding cards and rulings in its brief. After a second FAIL, stop
   and regroup, including when the rounds did not converge. At about 150 turns,
   stop and report progress and remaining work. [Repair rules](../../../CONTRIBUTING.md#deliver-a-change) · [Session limits](../../../docs/platform/contributing/delivery.md#agent-coordination-harness)
8. Follow the [landing merge rule](../../../docs/platform/contributing/delivery.md#when-to-run-the-landing-helper).
   Use the verified receipt and queue steps within merge authority.
   [Merge queue](../../../docs/platform/contributing/delivery.md#merge-queue)
