<!-- GitHub reads this template from `.github/pull_request_template.md` in the
public repository. Edit this file here for future OpenLup pull requests. The
one-time public-root projection is not an ongoing authoring route. -->

## Outcome and scope

<!-- Use this description as the task record. Remove unused prompts.
For a small edit give the change, check and result. For changed behavior
include why, affected cases, exclusions and expected proof. For shared
criteria use the optional block from docs/platform/contributing/delivery.md. -->

## Evidence

<!-- Observed results, material gaps and affected documentation. Keep
changing results outside any approved criteria block. -->

## Risk and rollback

<!-- What can break and how to revert. -->

## Checks

- [ ] Hosted required checks pass, or a failure is explained above and compared
      with the base. Locally I ran the tests I wrote, `npm run lint` and the
      ast-grep scan ([Deliver a change](../CONTRIBUTING.md#deliver-a-change));
      the [testing guide](../CONTRIBUTING.md#test-scope-and-diagnostics) covers scope and proof.
- [ ] Contributor-facing behaviour or commands changed here are documented in
      `README.md` and/or `CONTRIBUTING.md`.
- [ ] Generated navigation is current, and documentation this change makes stale
      is updated in this pull request.
- [ ] Every commit carries a `Signed-off-by:` line (`git commit -s`), and this
      description ends with yours. The queue uses the PR title and body for the landed commit. The
      Developer Certificate of Origin section of `CONTRIBUTING.md` explains what
      that line certifies.
- [ ] This pull request carries no deployment URL, no credential, and no
      personal data, in its text or in any screenshot.

## Notes for reviewers

- Check the accepted outcome, failure boundaries and unnecessary maintenance
  cost. Report concrete mechanisms and effects, not style preferences or a quota.
- Include the `documentation` assessment in each native review report: canonical
  sections, stale claims and related instructions/examples; compare
  documentation-only claims with their source as well.
- AI assistance (agents and what they did, or none):
- Publication authority (actual maintainer task or bounded delivery scope):
- Native review evidence for the exact committed candidate, as required by the
  AI contribution policy; no claim that the maintainer personally read the diff:
- Source receipt submitted for the reviewed head:
