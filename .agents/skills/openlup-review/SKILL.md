---
name: openlup-review
description: Use when independently reviewing a prepared repository change or checking closure of material findings on a repair candidate.
---

# Review a change

1. Run `node scripts/agent-review-session.mjs status --explain`. Match
   `candidate.status` and its recorded base, head and tree to the brief.
   Resolve a dirty or stale candidate before reviewing. Read `requirements`
   for the floor and missing reports and `nextAction` for the pending step.
   [Native review and accountability](../../../docs/platform/contributing/delivery.md#native-review-and-accountability)
2. Use `git diff <base> <head>` for full scope. When `coverage.ordinaryAllowed`
   permits a repair delta, diff from `coverage.cumulativeFrom` or the prior
   candidate in the brief. Check each `openFindings` item and record its closure.
   When challenging a specification before implementation, check that each requirement can be enforced by a mechanism the repository allows, such as admission rules. Record any unenforceable requirement as a material spec finding.
   In code review, treat an unenforceable requirement from an out-of-tree brief or specification as advice.
   Follow the full-review conditions and reviewer floor in the delivery rules.
   [Repair and review scope](../../../CONTRIBUTING.md#deliver-a-change)
3. If the change touches money or subscriptions, trace the affected boundary
   using the delivery risk tiers. Check the subscription delivery-alignment
   invariant, idempotency and replay where applicable. Inspect success and
   refusal evidence against real PostgreSQL for changed durable behavior.
   In any change, these test findings are material: a removed or weakened
   assertion, or an added skip, that leaves a retained contract unprotected
   (show the break no remaining test detects); proof of a repeated effect that
   replaces the owner blocking the repeat with a double; a criteria witness
   moved out of required CI. Costly new setup that repeats an existing witness
   of the same failure at the same boundary is material only with measured
   cost. Other test cleanup is advice.
   [Risk tiers](../../../CONTRIBUTING.md#deliver-a-change) · [Boundary review](../../../docs/platform/contributing/delivery.md#changes-that-cross-a-contract-boundary) · [Subscription invariant](../../../AGENTS.md#architecture-rules) · [Database proof](../../../docs/platform/contributing/testing.md#separate-db-package-and-coverage-proof)
4. Return a report for `node scripts/agent-review-session.mjs record .context/scratch/agent-review/report.json`.
   Use `FAIL` only with a material finding. Give each finding a stable `id`
   and put `file:line`, the failing behavior and criterion, and the reproducing
   input or failing proof in `summary`. Use `PASS` for advice-only reports and
   mark advice `material: false`. Put the IDs of verified fixes in `closes`.
   For an ordinary delta include `ordinary: true` and the `coverage.delta`
   digest as `delta`. [Report format](../../../docs/platform/contributing/delivery.md#native-review-and-accountability) · [Material test gaps](../../../docs/platform/contributing/testing.md#sufficient-evidence-and-material-test-gaps)

   ```json
   { "reviewer": "<context ID>", "cold": true, "verdict": "FAIL",
     "tree": "<reviewed tree>", "documentation": "<claims checked and result>",
     "findings": [{ "id": "<stable ID>", "material": true,
       "summary": "<file:line> <failing behavior and criterion> <proof>" }],
     "closes": [] }
   ```
