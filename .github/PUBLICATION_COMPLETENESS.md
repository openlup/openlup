# Publication completeness

Status: historical record, 2026-09-18.

## The one-time root claim

**The first public OpenLup root is a mechanically derived, fresh-history subset
of the pre-split development repository, not a hand-assembled copy.**

At that one final split, nobody decides file by file what to include. A catalog
of surface families assigns every tracked pre-split path to exactly one family,
each family is publishable or withheld, and the parentless public root contains
exactly the selected families plus declared deterministic projections. A path
that belongs to no family is a hard error, so "we forgot to publish it" and "we
quietly dropped it" are failures the act refuses.

The derived result becomes the public **platform monorepo**: framework,
official modules, reference app, and tools. It is not an adopter repository.
Velipet and every external adopter keep their application, brand, catalogue and
private extensions in separate repositories.

**After activation there is no mirror.** The public OpenLup repository is the
sole editable source for generic platform work and creates later previews and
stable releases from its own history. Velipet consumes those releases; it never
pushes generic changes back through a private-to-public sync.

## Why this is stated at all

Projects opened from a private product repository are routinely asked whether
their first public tree omitted inconvenient source. The honest answer is a
procedure and immutable receipt for that root, followed by one unambiguous
upstream. That is the pattern this file adopts; it is provenance for the split,
not an architecture for ongoing mirroring.

## How to falsify it

Before activation, receipt issuance on the exact private act SHA was procedurally contingent on four green source-only gate classes. The tracked contract binds declared inputs, and the receipt binds the resulting public commit, contract and declared drift; it contains neither gate-output artifacts nor the private source commit.

| Source-only act gate | What a red run proves is wrong |
|---|---|
| partition/readiness scanner | the partition is not total: some tracked path is unclassified, a family selector is stale, or a withheld/published boundary moved without being declared |
| split-manifest derivation | the list of what a published tree contains is not derivable from the catalog |
| split rehearsal | the published partition does not compose and typecheck on its own outside this repository |
| clean-install proof | the projected dependency manifest does not install and build from a clean state |

These are provenance labels, not public commands. After activation, run `npm run oss:published-tree -- --policy` (also `--inventory` and `--typecheck`), `npm test`, and `npm run build`; the immutable root receipt remains a public commit/contract and declared-drift readback, not an execution log.

## What is deliberately not built

**There is deliberately no recurring private-to-public mirror.** The canonical
export is a one-time activation instrument: it materializes and commits the
parentless root only after the four checks above, then produces the immutable
receipt used by the split runbook. Once public authority is activated, that
instrument has no release role; later OpenLup releases originate in the public
repository.

## Publication is not a support artifact

Completeness, release identity and support answer different questions:

| Evidence | What it proves | What it does not prove |
| --- | --- | --- |
| green completeness checks | every tracked input was classified and the public tree matches the derivation | the stable API commitment, the supported installation, support, or an upgrade path |
| immutable source-preview release | exact preview bytes can be reproduced | compatibility, external-adopter support, or stable SemVer |
| stable platform release/BOM | the named packages, images, composition and thin app form one supported artifact set | support for arbitrary branches, commits, source checkouts, ejected files, or community modules |

The one final split opened the source preview, before the stable 1.0.0 package
line. It initially served evaluation and the temporary source bridge exclusive to Velipet. That bridge is a first-party
transition necessitated by the fresh-history split, not a public adopter install
or update channel. A source checkout that happens to build is not promoted into
a supported artifact by accident.

Stable commitments are defined in the
[stability reference](../packages/core/docs/guide/reference/stability.md#public-api)
and [install support policy](INSTALL_SUPPORT_POLICY.md), independently of source
publication completeness.

## What this claim does **not** say

It says nothing about the platform's feature scope or support.

Completeness here means *the published tree is the whole of what the derivation
selects*. It is not a statement about feature scope, supported installation or
self-host certification. The
[stability reference](../packages/core/docs/guide/reference/stability.md#public-api)
owns the stable 1.x commitment, and the
[starter limits](../packages/core/docs/guide/reference/limits.md) list the
evaluation boundaries and starter refusals.
The live capability numerator/denominator is source-only pre-act state and is not embedded in the immutable receipt; this policy deliberately embeds no snapshot
that can drift when the capability registry changes. Use the
[install support policy](INSTALL_SUPPORT_POLICY.md) to select the supported
composition rather than inferring it from publication checks.

Reading a green completeness check as a readiness signal would be exactly the
wrong inference. A tree can be completely published and still lack a capability
an application needs.
