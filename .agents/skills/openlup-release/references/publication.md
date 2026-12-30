# Publication checklist

## Release notes

Write one English release body for the whole set, using the net candidate changes, versioned changelogs and upgrade guide. Lead with changes that matter to adopters. Cover material fixes, maturity and opt-in defaults, supported profiles, configuration and ordered migration or upgrade actions. State which evidence supports behavioural claims. Call a package unchanged only after reviewing its runtime, exports and SQL.

Include the tagged Core upgrade page at `https://github.com/openlup/openlup/blob/openlup-core-v<version>/packages/core/docs/guide/upgrade/v<major>-<minor>-<patch>.md` and the exact starter carrier path `examples/neutral-store/release-inputs/openlup-core-v<version>/`. Match the packed guide and changelogs. Keep the approved body, including trailing newline if present, for dispatch and recovery.

## Public surfaces

Record the outcome and evidence for each surface, including those that need no change.

| Surface | Prepare before tagging | Verify or update after publication |
| --- | --- | --- |
| GitHub Releases | Review the common note body, version and target. | Verify each annotated tag, immutable App-authored release, exact body and GitHub attestation. |
| Root [README](../../../../README.md) | Draft changes to stable status, highlights, upgrade links and capability or support claims. | Update current set after whole-set verification. A documentation patch can keep the feature minor's highlights. |
| [Roadmap](../../../../ROADMAP.md) | Review directly because the docs-pass path filter omits it. Draft the date, npm set, Current status and affected module or adapter rows. | Update current set after whole-set verification. Advance statuses only for shipped capabilities, preserve first-shipped versions and tie qualification claims to the qualification receipt. |
| GitHub About | Compare the repository description, website and topics with the verified product position. | Apply and read back changes when the release warrants them and settings edits are authorized. |
| npm/npmjs | For each package, review its `README.md`, `AGENTS.md`, `CHANGELOG.md` and manifest fields `description`, `keywords`, `homepage`, `repository` and `bugs`. Check the packed files and versioned links. | Run `npm run release:verify-presentation -- --release-tag openlup-core-v<version>` to confirm registry metadata, packed `README.md`, and non-empty rendered `npmjs.com` pages for every publishable package. Inspect any bot-challenged page manually in a browser. [npmjs refreshes the README on a new publication](https://docs.npmjs.com/about-package-readme-files/). |
| Reader guide, starter and distribution docs | Follow docs-pass ownership for affected adoption, upgrade, settings and migration pages. Preserve historical pins. Check website references if a checkout was supplied. | Land the carrier follow-up and reconcile claims about supported installations or qualified distribution with the owning evidence. Website edits and deployment require their own scope. |

The tagged commit must carry the packed presentation. Draft public announcements during preparation and use candidate wording until publication is verified. For a new current-set claim, require the exact candidate at `latest` for every inventory package. Keep published and qualified status distinct. Retain the previous complete set's coordinates while publication is partial.

## Verification and starter carrier

Use the [published-package verification guide](../../../../packages/core/docs/guide/how-to/operate/verify-published-packages.md) for each package from the tagged inventory. Verify the exact GitHub tag and body, fetched tarball integrity and signed provenance bound to the expected source, workflow and SHA. A successful Actions run is insufficient. Newer `latest` tags are compatible with authenticating a historical set.

Follow [registry qualification](../../../../docs/platform/DISTRIBUTION_EVIDENCE.md#exact-published-set-qualification) for the exact Core tag and SHA. If propagation delayed the tutorial, use the policy's authorized recovery route. A manual qualification can keep `publish_image` at its default `false`. Record the retained receipt and applicable distribution evidence.

After qualification, add the hosted `starter-carrier` artifact's exact `manifest.json` and `package-lock.json` beside the committed snapshot in a reviewed follow-up. Include both `sourceOnly` ownership rows and the hosted extraction proof. Record the commit that introduces the pair for the next upgrade guide.

## Partial publication

Keep the queue open. Reconcile every parallel leg first, including npm jobs already triggered. Reuse the frozen record and check the new run and attempt against it before approval. Fresh-main audit drift can leave a partial set ineligible. Stop that release for maintainer recovery, even when some legs succeeded.

Use the [set recovery policy](../../../../.github/VERSIONING_AND_EOL.md#resuming-a-set). Check Actions for in-flight work, and use the owning [registry checks](../../../../scripts/packages/package-release.ts) to distinguish propagation, absence, withdrawal and supersession. Preserve the existing release bodies. If any package is withdrawn, overtaken or inconsistent, stop before retrying or redispatching the set.

| Observed state | Authorized recovery |
| --- | --- |
| Matching tag, release and npm tarball | Keep the result. A set resume skips this package. |
| Matching tag and release, npm version never held | Diagnose the original failed **Publish Packages** run. After repair use **Re-run all jobs** to obtain a fresh audit. |
| Tag and release absent, npm version never held | Resume the set with the same version, target and note bytes. |
| Tag without release, mismatched evidence, withdrawn or overtaken version | Stop and record the conflict for the maintainer's documented forward repair. |

When every GitHub release already exists, recover the original failed npm workflow. A set dispatch has no remaining GitHub release to create. Keep tags, published package versions and the release approval path intact.
