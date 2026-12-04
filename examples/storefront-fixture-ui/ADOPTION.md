# Adoption log

The example was built against the extracted starter and installed OpenLup 1.5.1 contracts. The target was one 320 px fixture configuration with a normal checkout, pending payment recovery and a control that could detect a false paid state. The main risks were the starter-specific action wire format and treating transport uncertainty as a paid or terminal order.

## Guide lookups

| Query or direct lookup | Did it answer? |
| --- | --- |
| `storefront controller checkout action` | Yes for the controller and where to find its bindings. The action wire format required the extracted starter. |
| `storefront runner fixture static-root arrange` | Yes for adapter and fixture-tier concepts. The starter proof notes gave the exact fixture host flags. |
| `starter host action route request payload checkout status read` | Partly. The upgrade notes led to shared transport and continuation bookkeeping. They did not give the complete action request and reply shapes. |
| `how-to/build/resume-checkout-in-the-browser.md`, controller, snapshots, anchors, proof file, adapter and fixture sections | Yes for storage, replay, outcome classification, the React hook, anchors and runner setup. Its custom adapter example uses a PostgreSQL observer. |
| `reference/storefront-scenarios.md`, one-time and fixture scenarios | Yes. It gave the `reload_pending_attempt` stimulus, expected states, two outcomes and control. |
| Extracted starter proof notes, fixture preview section | Yes. They gave `--data-mode fixture --static-root`, the fixture session and observer API, banner placement, and port selection. |

The installed guide lacked a runnable fixture harness for a custom React UI, a full `arrange` example across separate details and review screens, and the starter’s concrete cart, action-header and token-payment shapes. The extracted starter and installed testing contracts supplied those details.

## Publication and install

- The first policy run stopped with `documentation: expected a materialized file: .context/blind/store/`. A process-local Git excludes file did not change it. Temporarily moving the supplied `.context` out of the scan exposed `documentation: unknown path examples/storefront-fixture-ui/.gitignore`. The inputs were restored after each run.
- The example needs per-file `public-output` entries in `config/openlup-publication-catalog.json` and one directory entry in `config/doc-routing.json`. The catalogue entries alone still produced `documentation: unknown path examples/storefront-fixture-ui/.gitignore`. With both registrations, the check requested `documentation source map is stale; run --policy --docs-update`. The policy’s generator refreshed `docs/platform/SOURCE_MAP.md`.
- After registration the policy reported `materialized output inventory mismatch` for the example’s untracked files. The task prohibited Git writes, so they could not enter that inventory during this run.
- The npm cache contained the React and router tarballs. I projected the example lockfile from the root’s pinned versions and used the two supplied OpenLup tarballs. The first projection call used a malformed path for the temporarily moved input. Correcting it produced the lock that the offline install accepted. npm warned about optional `fsevents` install scripts. No installed registry dependency version differed from the root lock inventory.

## Assumptions checked while working

| Assumption | Reason and result |
| --- | --- |
| A process-local `core.excludesFile` could hide the extracted starter from the policy scanner. | It filtered ordinary Git discovery. The wrapped policy still saw `.context/blind/store/`. Moving the input aside for the check exposed the example’s own policy result. |
| Publication catalogue entries might be sufficient. | The existing own-stack example used per-file entries. The checker still refused the new paths until the documentation route was present as well. |
| The projected lock could install without registry metadata. | Cached tarballs were present even where a package’s metadata entry was absent. The offline install succeeded. |
| The starter’s continuation UUID could be used directly as the idempotency key. | The guide’s generic key example uses a different format. The extracted host requires a 16–100 character alphanumeric or hyphen-delimited header and the extracted bindings use the UUID unchanged for create and continuation. |
| The fixture checkout needed contact and consent plus the fixture cart, quote and terms revision. | The fixture host checks these values. The native database action expects a fuller buyer and delivery payload, so this example targets the fixture action. |
| A token-based payment key could be derived from the order reference for the first attempt and from the authoritative declined attempt reference for retry. | The fixture actions use a per-order command map and can verify the expected attempt reference. An authoritative payment inspection supplies that reference. |
| The fixture host could serve this bundle without building the starter’s own client or its embedded card module. | The proof uses the token-payment operations and the host’s scripted outcome endpoint. The fixture card module has a separate route and is outside this flow. |
| A fixture scenario address would create an isolated cookie session and redirect into the selected cart. | Verified in the extracted fixture host’s routing code. The adapter opens that address for each run. |
| The package’s default rearrangement would also call custom `arrange`. | The installed runner uses default arrangement or retypes anchored fields on a `rearrange` step. `reload_pending_attempt` needs no rearrangement and exercises the reload and payment status directly. |
| Playwright could read the ephemeral host port from a named standard-output capture. | The installed Playwright contract maps named groups to uppercase environment variables. The example uses `FIXTURE_ORIGIN`. |
| A shell process listing was available to diagnose the lane wait. | `ps` was denied by the sandbox. The resource gate already reported the active owner and heartbeat. |
| A few source paths had conventional names. | `host/fixture.ts`, `runnerBuyer.ts`, `storefront/anchors.js` and a `purchaseContinuation/` directory were wrong guesses. The relevant files were `fixture-mode.ts`, `runnerTypes.ts`, `anchor.js` and `purchaseContinuation.ts` with its imported implementation. |
| The catalogue's execution digest might be a hash of the manifest or its scripts. | Raw and normalized variants of the existing example did not match. The publication check had reported an inventory mismatch without requesting an execution-digest entry. |

## Arrangement and verification

`arrangeCheckout` occupies lines 15–35 of `storefront-adapter.js` (21 lines including the declaration and closing brace). It opens the fixture address, follows the checkout anchor, fills email and last name by anchor and first name by selector, opens the review step, and ticks the consent anchor twice around settling. It also checks for horizontal overflow. The runner resolves **Place order** by anchor and **Continue to payment** by selector.

- The offline install, Vite build and scoped AST scan passed. The combined build and proof command waited 1,961 seconds for the shared `openlup:local-tests` lane.
- Playwright started the fixture host and attempted both Chromium tests. macOS denied `MachPortRendezvousServer` registration with `Permission denied (1100)` before either test body ran. `arrangeCheckout` was never reached and no fixture verdict was written.
- The first final policy retry reported `inline-code repository path is missing` on a reference to the extracted starter’s proof notes. I changed the reference to prose. The recheck advanced to the materialized output inventory mismatch below.

- The HTTP smoke check started the extracted host against the production build in fixture mode. It verified the CSP, quote, order placement, pending status after reconstructing the controller, one attempt and one capture in the fixture ledger, and the expired-link refusal. Browser interaction and viewport assertions remain unverified.
- The final policy run reported this inventory mismatch. The path registrations and regenerated source map were already recognized by the checker. Git activity stayed read-only.

```text
materialized output inventory mismatch (missing examples/storefront-fixture-ui/.gitignore, examples/storefront-fixture-ui/ADOPTION.md, examples/storefront-fixture-ui/README.md, examples/storefront-fixture-ui/checkout.js, examples/storefront-fixture-ui/index.html, examples/storefront-fixture-ui/main.jsx, examples/storefront-fixture-ui/package-lock.json, examples/storefront-fixture-ui/package.json, examples/storefront-fixture-ui/playwright.config.js, examples/storefront-fixture-ui/storefront-adapter.js, examples/storefront-fixture-ui/storefront-proof.json, examples/storefront-fixture-ui/storefront.spec.js, examples/storefront-fixture-ui/styles.css; extra none)
```

## Run record

- Wall clock 56.2 minutes, including shared-lane waits. Start 2026-12-04T19:17:19.000Z, finish 2026-12-04T20:13:33.422Z.
- 58 shell invocations, including 12 resource-gate invocations. Each compound shell body counts once. Polls and patch-tool calls are excluded.
- Chromium’s headless shell was cached. The launch attempt established that the sandbox could not register its macOS bootstrap port.

To rerun the browser proof from the repository root in an environment that can launch Chromium, use the existing Vite build and run the following command.

```sh
ai-resource-gate run --wait --queue-timeout 5400 --pool-size 1 openlup:local-tests -- \
  npm run safe:run -- exec --skip-gh -- npm --prefix examples/storefront-fixture-ui run proof
```

## Repair

Elapsed time was about 2.3 minutes, including 67 seconds waiting for the local test lane for the scoped AST scan.

The supplied browser verdict for `reload_pending_attempt` stopped at clean-run step 0 with `arrange_failed` and `TypeError`. The installed `PageHandle` declaration requires a timeout options object for `perform` and `fill`. The first `perform` threw while destructuring the missing options, before looking up the checkout link. The adapter now passes a five-second timeout to both clicks, all three text fills, and both consent checks.

| Guide query | Did it answer? |
| --- | --- |
| `arrange_failed` in the storefront verdict reference | Partly. It identified the failing stage and gave two repair paths. The exception name alone did not identify the failing call. |
| `routes.selectionEntry` and `adapter.*arrange` in the browser checkout how-to | Partly. It described route-based setup and adapter overrides. Its example did not implement `arrange`. |
| `PageHandle` and `fill` in the 1.5.0 upgrade notes | Partly. It explained text blur and the settle-and-tick sequence for consent. The installed declaration supplied the required method arguments. |
| `reload_pending_attempt` in the storefront scenarios reference | Yes. It confirmed the one-time scenario and its pending, reload, settlement, and blocked-read sequence. |

I considered whether the missing `routes.selectionEntry` caused the failure. The installed runner calls the supplied `arrange` at this step, and that function opens the fixture scenario address itself. I checked the installed runner’s buyer construction and confirmed that it supplies both `first_name` and `last_name` as strings. The guide lacked the `perform` and `fill` signatures and a custom arrangement example showing a complete call to either method.

I read the verdict and example with `cat`, searched the installed guide and package with `rg`, and opened the relevant passages and declarations with `sed`. I ran the unit command twice. Before the fix it reproduced the missing `timeoutMs` `TypeError` at the first click. After the fix it verified the arrangement through the installed `createPageHandle` with an in-memory page, including both consent checks. The scoped AST scan passed. The browser proof still needs a Chromium run.

```sh
ai-resource-gate run --wait --queue-timeout 5400 --pool-size 1 openlup:local-tests -- \
  npm run safe:run -- exec --skip-gh -- node --test examples/storefront-fixture-ui/storefront-adapter.test.js

ai-resource-gate run --wait --queue-timeout 5400 --pool-size 1 openlup:local-tests -- \
  npm run safe:run -- exec --skip-gh -- npx --no -- ast-grep scan \
  --error=no-suppress-all --error=unused-suppression \
  examples/storefront-fixture-ui/storefront-adapter.js examples/storefront-fixture-ui/storefront-adapter.test.js
```
