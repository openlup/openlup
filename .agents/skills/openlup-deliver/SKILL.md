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
   [Specification](../../../docs/platform/contributing/delivery.md#write-a-change-specification) · [Add a setting](../../../CONTRIBUTING.md#add-a-setting) · [Contribute existing adopter code, then refactor](../../../CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor)
3. Before review, check the candidate against the task record.
   - Map every case in each matrix or table in the specification to a named test before reporting done.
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
   after edits and `npm run lint` before committing. Run
   `npm run preflight -- --affected` before review. Require exit zero, act on
   `FAIL <check>` and its indented diagnostics, and explain each `WARN` in the
   task record. Report the total and longest check from `preflight: wall time`.
   [Contribution checks](../../../CONTRIBUTING.md#contribution-checks) · [Run and inspect](../../../docs/platform/contributing/testing.md#run-and-inspect)
5. Run `git commit --signoff`.
   Run `npm run preflight -- --affected` on the final committed HEAD. After any fix, rerun it once on the new HEAD.
   Within submission authority, run
   `npm run pr:open -- create --title "$TITLE" --body-file "$TASK_RECORD"`
   to push and open a draft, then `npm run pr:open -- ready "$PR"` when review starts.
   [Delivery sequence](../../../CONTRIBUTING.md#deliver-a-change) · [PR commands](../../../docs/platform/contributing/delivery.md#agent-coordination-harness)
6. Use the native review commands with the approved intent and confirmed reports.
   [Native review and accountability](../../../docs/platform/contributing/delivery.md#native-review-and-accountability)

   ```sh
   node scripts/agent-review-session.mjs prepare .context/scratch/agent-review/intent.json
   node scripts/agent-review-session.mjs status --explain
   node scripts/agent-review-session.mjs record report.json
   node scripts/agent-review-session.mjs verify
   node scripts/agent-review-session.mjs receipt "$PR"
   ```

7. Record each FAIL. Start each repair round in a fresh writer session with
   the open finding cards and rulings in its brief. After a second FAIL, stop
   and regroup, including when the rounds did not converge. At about 150 turns,
   stop and report progress and remaining work. [Repair rules](../../../CONTRIBUTING.md#deliver-a-change) · [Session limits](../../../docs/platform/contributing/delivery.md#agent-coordination-harness)
8. When integration needs a merge, run `npm run landing:merge` from a clean
   committed checkout with refreshed `origin/main`. Use the verified receipt
   and queue steps within merge authority. [Landing carriers](../../../docs/platform/contributing/delivery.md#derived-landing-carriers) · [Merge queue](../../../docs/platform/contributing/delivery.md#merge-queue)
