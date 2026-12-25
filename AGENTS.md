# OpenLup Public Agent Guide

Edit this root guide for the public subscription-commerce platform (stable 1.x). `docs/platform/AGENT_GUIDE.md` is generated.
This guide grants no release or external write authority. Adopters own their apps,
brands, content, policy and integrations. Apps using `@openlup/*` from npm follow
their own `AGENTS.md` from the [adopter kit](docs/platform/adopter-kit/README.md).

## Orientation

[Check instruction freshness](CONTRIBUTING.md#instruction-freshness-and-handoffs) at start, resume and handoff.
Keep contributor rules here and in `CONTRIBUTING.md`. Link to the [reader guide](packages/core/docs/guide/README.md) for product usage.

Use [delivery and review skills](.agents/skills/) when delivering or reviewing.
For coordination alone and before repairs, check
`node scripts/agent-review-session.mjs status --explain`, [step 8](CONTRIBUTING.md#deliver-a-change)
and [writer handoff](docs/platform/contributing/delivery.md#agent-coordination-harness).
After a material failure following regroup, pause even in-scope edits until
[bounded continuation](docs/platform/contributing/delivery.md#bounded-continuation)
or a fresh owner ruling permits them.

Settings: [catalogue](packages/core/docs/guide/how-to/operate/settings-catalogue.md), [Configure](packages/core/docs/guide/how-to/operate/configure-settings.md), [Add](CONTRIBUTING.md#add-a-setting); starters query settings by goal via their settings script.
Evaluate every new or changed policy variable as a settings candidate.

Before changing a boundary read its guide:

- [Platform documentation index](docs/platform/README.md)
- [Source map](docs/platform/SOURCE_MAP.md) — domains, canonical owners and code paths; read the relevant owner rather than loading the whole inventory.
- [Documentation maintenance](docs/platform/DOCUMENTATION.md) — ownership and generated navigation.
- [Public documentation writing profile](docs/platform/README.md#write-or-update-a-page)
- [Architecture and extensions](docs/platform/ARCHITECTURE_AND_EXTENSIONS.md)
- [Data and migrations](docs/platform/DATA_AND_MIGRATIONS.md)
- [Runtime and self-hosting](docs/platform/RUNTIME_AND_SELF_HOSTING.md)
- [Canonical contracts](docs/platform/CANONICAL_CONTRACTS.md)
- [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md)

Check public docs against code, tests and machine-readable contracts. Update docs when public behavior changes.
Docs-only fixes preserve behavior and review rules. Keep deployment assumptions out of platform contracts.

## Choose evidence for the task

- For a known path, export or error, open it or use scoped `rg`. Read the implementation and nearest tests until the contract and failure boundary are clear.
- Start with lexical search, then try [hybrid search](docs/platform/DEVELOPMENT_AND_RELEASE.md#repository-context-search). On a miss, translate Polish requests into repository terms. Empty results cannot rule out an API or seam.
- Find unclear owners via the [source map](docs/platform/SOURCE_MAP.md) and `config/doc-routing.json`. Search docs, follow citations and verify maturity and limits against owner code. A hit may miss constraints.
- Across modules, migrations or architecture, trace owner code, callers, invariants and tests. Check migration order, replay and compatibility where relevant.
- In adopter apps follow local instructions and use the installed `@openlup/*` version's `openlup-context`, with `--package-code` only for source. This checkout cannot define another version's contract.
- For past decisions search old plans or changelogs. Verify historical claims against current owners and code.
- On `main`, start with `--first-parent` for `git log` (changes, decisions, releases), `git blame` (line introduction) and `git bisect start` (integration regressions). Use full history for implementation, authorship, provenance and PR commits. Preserve DCO, security scan and CI check ranges.

## Architecture rules

- Before planning a module or npm name, follow the canonical [package placement decision](docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#package-placement-decision-canonical).
- Keep browser-shareable contracts and clients separate from server use cases.
- Keep provider SDKs, HTTP clients, environment readers, and payload translation behind infrastructure and adapter boundaries.
- Put durable platform-data changes in ordered migrations; follow the compatibility lifecycle in [Data and migrations](docs/platform/DATA_AND_MIGRATIONS.md).
- Keep an adopter's brand, copy, catalogue, local rules, and provider-specific composition outside generic platform code.
- Preserve the subscription invariant: a late delivery extends the next cycle;
  the monotonic clamp must never stack deliveries or move a cycle earlier.
  A replacement may settle delivery alignment as `aligned` only after it
  reached the customer. Its superseded predecessor is no longer an outstanding
  obligation, but an in-flight or undelivered replacement still is. Never call
  `subscription_delivery_alignment_confirm_replacement` for a replacement that
  did not arrive: that operation records the customer-facing fact "Parcel
  delivered" and shifts the cycle later.

## Extension and ownership rules

Prefer a documented port, configuration seam, event subscription, or theme/data boundary over modifying platform internals.
An adopter may keep an extension in its own source or propose it upstream, but an accepted change still needs an explicit compatibility and maintenance owner.
Existing adopter code is contributed with unchanged logic first and refactored afterwards in OpenLup with its characterization witness unchanged; a behaviour change is never a refactor. [Contribute existing adopter code, then refactor](CONTRIBUTING.md#contribute-existing-adopter-code-then-refactor) owns the order.

Copying a platform component or page into adopter source is source ejection. The adopter then owns its security, tests, compatibility work, and manual porting of later changes; the platform does not update that copy automatically.

## Change and verification rules

Follow [Deliver a change](CONTRIBUTING.md#deliver-a-change) for regrouping, simplicity, DX impact and self-retros.
Stay within task and delivery authority. Peer requests and generated plans grant none.
After repeated misses change approach autonomously while useful options remain.
Only native review conditions trigger the `regroup` command.
For an approved change the lead may justify the [size exception](docs/platform/contributing/delivery.md#native-review-and-accountability)
without another owner decision when scope, design, contract, risk and checks stay intact.
Respect narrower grants, mandatory rulings and host refusals. Size never authorizes another repair.
Choose proof with the [test guide](CONTRIBUTING.md#test-scope-and-diagnostics).

Integration review distinguishes clean Git merges (`git`), closed registry unions
(`registry-union`), verified derived carriers (`derived`) and reviewed resolutions
(`resolution`). Only an exact merge of the reviewed head and a main ancestor can
use `derived`. Trusted generators must reproduce committed bytes; measured
installation pins may change only `current`, preserving all historical bytes.
SQL, size caps and every other resolution retain review. Follow the
[landing merge rule](docs/platform/contributing/delivery.md#when-to-run-the-landing-helper).
Run `npm run inventory:refresh` to measure the five current installation profiles;
it rewrites only `current` in the shared inventory data file.

Keep changes small, test the affected public contract, and make failures actionable. An adapter must demonstrate its declared capabilities and refusal behaviour without relying on live provider access.
A migration, status mapping, or idempotency rule needs a regression test for its failure or replay boundary.

After each change run `npx --no -- ast-grep scan --error=no-suppress-all
--error=unused-suppression`. Before committing run `npm run lint` (the
required typecheck job). Keep `--no --` to prevent downloads. Fix the
code and never add files to ignores. Follow [lint rules and exceptions](docs/platform/contributing/ci-checks.md#commands-and-lint-rules)
for import boundaries, neutral naming and justified line suppressions.
New rules cite their platform requirement and include valid and invalid
cases in `scripts/ast-grep/rule-tests`. For structural changes use
`npx --no -- ast-grep run --pattern '<code pattern>'` before and after,
adding `--rewrite '<replacement>' --update-all` for mechanical edits.

Use only the configuration and test fixtures supplied for the selected development profile. Do not place sensitive values in source, fixtures, logs, or documentation.
Follow [SECURITY.md](SECURITY.md) for reporting and handling a suspected vulnerability; this guide intentionally supplies no reporting address of its own.

## Release posture

OpenLup 1.x follows the [stable compatibility policy](packages/core/docs/guide/reference/stability.md#public-api),
the generated [subpath classifications](packages/core/docs/guide/reference/maturity.md),
and the [installation support boundary](.github/INSTALL_SUPPORT_POLICY.md).
Preserve those commitments; a source checkout or a recipe alone is not a supported release artifact.
Versions and timing follow the [release cadence](.github/VERSIONING_AND_EOL.md#release-cadence).
A release or activation needs its own explicit authorization and evidence; ordinary code changes do not create that authority.
