---
name: openlup-release
description: Prepare, publish, verify or resume a stable OpenLup npm package-set release, including release notes, GitHub and npm presentation, roadmap updates and qualification.
---

# Release OpenLup

Use the [package release policy](../../../.github/VERSIONING_AND_EOL.md#package-releases) and [release procedure](../../../docs/platform/DEVELOPMENT_AND_RELEASE.md#releasing-a-package) from this checkout. A stable set has one version and one reviewed commit, exact internal pins, and a separate tag, GitHub release and npm publication per package. Derive the publishable set from the candidate's [package inventory](../../../config/openlup-packages.json). Use the policy's own route for a source preview or an explicitly requested single-package release.

## Start at the requested stage

- **Plan or draft notes.** Compare the intended target with the previous complete GitHub/npm set. Propose the version, draft notes and identify unresolved checks and public updates.
- **Prepare.** Use [openlup-deliver](../openlup-deliver/SKILL.md) for a reviewed preparation PR within the task's authority. A combined implementation and set bump requires the policy's explicitly accepted route. Stop at preparation unless dispatch is authorized.
- **Publish.** Use the exact reviewed candidate, version and note body. The task must authorize dispatch and the maintainer must approve the protected `release` environment.
- **Verify or resume.** Inspect the per-package live state and Actions runs first. Verification only reads state. Take recovery actions within the maintainer's authority using the [recovery route](references/publication.md#partial-publication).

## Keep an operator record

Use `npm run --silent release:set -- plan --version <version>` before the bump.
At the first preparation action run `prepare --version <version> --record <dir>`
through the same command. Use the name of a private child directory of
`~/.openlup-releases` outside the checkout. Both directories require mode `0700`.
Use `status --record <dir>` at handoff. Follow the
[operator procedure](../../../docs/platform/DEVELOPMENT_AND_RELEASE.md#release-operator-record).
Recorded observations never grant authority or replace live checks.

## Prepare the candidate

Keep unrelated merges open throughout. Follow the [candidate procedure](../../../docs/platform/DEVELOPMENT_AND_RELEASE.md#releasing-a-package) in an isolated worktree. Reconcile intervening merges in the preparation PR and verify its actual integration tree. Freeze that reviewed SHA even while its checks are pending. Later changes belong to the next set.

1. Reconcile GitHub tags and actual npm versions for every publishable package. Choose a version above every version held by npm. Compare the intended target with the previous complete set, using net changes, PRs, changelog fragments, public API snapshots, migration catalogues, settings and starter inputs. Classify the set as patch, minor or major by the [package release rules](../../../.github/VERSIONING_AND_EOL.md#package-releases), including the security-hardening exception.
2. Run `npm run release:docs-pass` at the candidate before bumping and retain its output for the PR. Pass `-- --since <previous-core-tag>` when the inferred baseline differs and `--website <checkout>` when the website checkout is available. Run `npm run release:bump -- --set <version>` once for a fresh candidate. For an already prepared version, inspect the generated outputs and refresh affected preparation evidence instead of bumping again.
3. Review the manifests and exact pins, changelogs, release index, upgrade page and repinned guide links. Prepare the public surfaces in the [publication checklist](references/publication.md), including the packed README and metadata for each package. Freeze the reviewed GitHub note body as an exact UTF-8 file and record its SHA-256 in the task record.
4. Follow the [release procedure](../../../docs/platform/DEVELOPMENT_AND_RELEASE.md#releasing-a-package) for the source-release contract refresh, cold packing and committed candidate starter snapshot, including the adjacent upgrade proof. After a bound input changes, refresh the affected evidence before selecting the exact reviewed SHA on the first-parent line of `main`.

## Publish and close

1. On the exact SHA, verify the hosted contexts and repeat the exact-target pack checks in the owning procedure. Recheck registry versions, release states and in-flight Actions runs. Observe active runs. If a candidate tag, release or npm version already exists, decide the next action using [partial publication](references/publication.md#partial-publication). For a fresh set, use dispatch authority to run [Publish Package](../../../.github/workflows/publish-package.yml) from `main` with `package=all`, `version`, `target_commit` and the exact reviewed `notes` bytes. For sets generate JSON with `node --experimental-strip-types scripts/packages/package-release.ts candidate <record-directory>` on the detached target. Only on success use the captured file with `gh workflow run … --json`. Compare the actual preflight summary with the reviewed record before approval. Capture the run. The protected approval lets the release App publish the immutable GitHub releases, which trigger [npm publishing](../../../.github/workflows/publish-packages.yml) through OIDC.
2. Observe each package through GitHub and npm verification. Then track [exact-set qualification](../../../docs/platform/DISTRIBUTION_EVIDENCE.md#exact-published-set-qualification) and the [starter-carrier follow-up](references/publication.md#verification-and-starter-carrier). Apply the reviewed public updates as each evidence threshold is met.
3. Keep a release record with the version, SHA, notes digest, per-package release and publication links, verified registry and provenance results, qualification and carrier state, and each public surface's disposition. Report unresolved steps by package or surface. Hand off to an existing adopter task only when the release policy's coordination grant applies.
