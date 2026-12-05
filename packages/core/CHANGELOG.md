# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.6.0]

- Publishable on the npm `latest` dist-tag as `1.6.0`, from tag
  `openlup-core-v1.6.0`.

`openlup-context` improves CLI argument handling and subcommand ergonomics:
`openlup-context search` now accepts `--root <dir>` and the `--` end-of-options
separator for queries starting with `-`, option parsing rejects missing or
flag-like values with actionable errors, and every subcommand provides dedicated
`--help` / `-h` output.

`@openlup/core/platform-runtime` adds optional private object-storage operations
to `BlobStoragePort`: `read?(key)`, `signedReadUrl?(key, { expiresInSeconds })`
and `signedUploadUrl?(key, { expiresInSeconds, contentType })`. Signed URL
expiry values outside `1` to `604800` seconds refuse with
`blob_signed_url_expiry_invalid`.

`BlobStoragePort.signedUploadUrl` accepts optional `noOverwrite` and
`contentLengthBytes` for atomic create-only uploads and exact PUT body length.
Adapters that offer constrained grants refuse unsupported requests before
returning a URL. Omitting both options preserves existing grants.

- `@openlup/core/readiness` adds the optional `ReadinessInput.storefront` field and its `StorefrontReadinessObservation` type. Both are experimental.

### Starter application (examples/neutral-store)

The managed checkout and account address forms mark their existing region controls with `storefrontAnchor.field.address_region`.

Migration: Run the packaged starter upgrade plan and apply steps. Pristine managed `client/pages/checkout.ts` and `client/pages/account.ts` files are replaced automatically. For customized files, reconcile the region anchor with the target files, preserve local changes separately and rerun plan and apply; conflicting managed bytes refuse the upgrade without writes. Startup refuses incomplete managed upgrades until reconciliation and apply finish. No installed policy change is required.

- A starter client declared in `owned/storefront-proof.json` can use its own build, TypeScript project, and dependencies. The host can serve it alongside the managed storefront. Both proof tiers report which build served each observed path, and the host accepts extra resource origins through `owned/host-policy.json`.

Migration: Upgrade replaces pristine host, build, and proof scripts and installs the managed unit reader and declaration project. Reconcile customized managed scripts with those copies and keep any existing client, proof, and host policy files. A previously supplied static root may continue using its startup flag. To use the declaration, install the unit with `npm --prefix owned/client ci` and remove the static-root flag. Startup refuses missing builds, managed asset collisions, inline entry scripts, and unsupported policy directives. No installed-policy step.

### Run the storefront proof with a supplied PostgreSQL database

- The starter can mark an empty disposable database and run the storefront
  proof against it without starting Docker. The proof checks the marker
  before issuing any other SQL and refuses a marked database with user
  relations. The proof passes a private runtime URL file to the host with
  `--database-url-file`, gives the browser proof a private owner URL file
  and can pass a prebuilt client with `--static-root`.

Migration: Upgrade replaces the pristine lifecycle, host, host argument parser,
installer, proof kit, runner, tests and proof notes. Preserve customized managed files before
restoring the predecessor bytes and retrying an upgrade that reports a
conflict. Reconcile local changes with the new proof options after applying.
Marking a database is needed only for a newly supplied disposable proof target.

- The starter host can open scripted checkout states and scenarios with `--data-mode fixture`. Fixture sessions use a cookie, have a subject ledger, and identify responses and pages as a fixture preview. Startup refuses credential options, accidental non-loopback exposure and configurations that require destination tax quotes.
- Pass `--static-root <directory>` to serve another client build in fixture mode. The host inserts the fixture banner after the opening body tag. Pages where the host cannot find an opening body tag receive HTTP 500 with `starter_fixture_banner_unplaceable`.
- In every data mode the host now serves only files whose real path stays inside the static root, so a symlink that leads out of the build gets HTTP 403. Startup refuses a static root that contains the quote acceptance key, the catalogue publication password or the mounted runtime credential (`starter_host_credential_file_exposed`). `--database-url-file` must contain a PostgreSQL URL. Lifecycle commands that start the host internally do not accept `--database-url-file`. `proof postgres` accepts `--static-root` and passes it to the host it starts.
- In every data mode, `/checkout` reads the `line` and `mode` selection query parameters. When a recovery link expires, the page offers a sign-in link. For an expired order, the page links back to the cart to start over.

Migration: pristine managed files are replaced and new fixture host files are installed. If apply reports local edits, reconcile the startup and checkout changes while preserving local composition. Keep the owned storefront proof file and ensure it names the active configuration, its surface routes and the selection entries used by the scenarios. Pass `--data-mode fixture` to the starter host without credential options. Include an explicit body tag in each HTML page in a supplied client build. Replace symlinks in a client build that point outside it with the files themselves, and keep credential files outside the static root. No installed-policy step.

- Use the starter’s `proof:fixture` script (`./lifecycle proof fixture`) to prove storefront scenarios. List the fixture state catalogue with `./lifecycle preview --states --json`.
- Start the preview host on loopback with `--port 0` to let the OS choose a free port. The host prints the assigned origin and uses it for origin checks unless you supply `--public-origin`. Fixture mode also accepts `--static-root` for a built client and inserts the preview banner even when the page's `<body>` has attributes. The scripted recovery status check can advance to the order and attempt reads after an inspection finds no recoverable action.

Migration: The upgrade replaces pristine managed proof, browser and lifecycle files. If apply finds local edits, reconcile them with the updated fixture project and retain the store’s routes and selections. Keep the owned storefront proof file or add it before starting a fixture proof. Use a tax-inclusive configuration and start without database credential options. Install Chromium for this proof. No installed-policy step.

- Fixture previews price carts from the owned catalogue using the managed `host/fixture-quote.ts`. `offer.validate` returns the display amounts, a quote estimate in `quote`, `expectedTotal` with the amount and currency, and `quoteAcceptance: null`.
- Fixture quotes apply the seeded one-time bundle, honor the minimum product payable and the subscription offer's effective window, and display included VAT using the installed quote's rounding. The fixture estimate retains per-component VAT evidence.
- The full `proof:postgres` run prices both quotes at the same instant and compares line amounts, delivery amounts, discounts, included VAT and totals with currency for both purchase modes without buyer history.
- Fixture mode accepts repeated `--public-origin` options. Set `--fixture-frame-ancestor` once to embed the fixture preview. Credential-free preview mode accepts a single `--public-origin`. Startup refuses duplicate origin authorities (`starter_public_origin_authority_duplicate`), an invalid frame ancestor (`starter_fixture_frame_ancestor_invalid`), framing without HTTPS on every admitted origin (`starter_fixture_frame_https_required`), and either option with a database target (`starter_host_origin_options_database_forbidden`).

Migration: Run the packaged starter upgrade plan and apply steps. Apply installs or replaces the pristine fixture quote and updates the managed quote configuration and installation seed. If locally customized files conflict, preserve those changes separately, restore the predecessor files, rerun plan and apply, and reconcile local customizations with the upgraded files. Startup refuses incomplete managed upgrades until reconciliation and apply finish. Keep the owned catalogue, demonstration seed and storefront proof selections. An embedded fixture preview needs HTTPS public origins and a single frame ancestor. Database hosts use the configured origin. No installed policy change is required.

- The shared subscription care configuration accepts the managed 61-day pause preset `2_months`. The shipped default and option order are preserved. Native pause controls continue to present their supported presets.

Migration: Replace pristine managed starter files with the packaged copies. For a customized `owned/settings-host.ts`, merge the supplied `renewal.subscriptionCare.pausePresets` descriptor and retention pause preset schema into the local binding, preserving the local configuration selector and defaults. Keep the existing preset list unless the managed host has installed its retention migration and chooses to expose the new preset. Startup continues to refuse empty or duplicate options and a default outside the options. No settings rows require changes.

- The native starter account now offers the deployed pause presets, including the 61-day `2_months` option when configured. The settings descriptor explains that native pause save offers still use the three supported save-offer presets.

Migration: Upgrade the managed starter files from the packaged copy. Replace the pristine `renewal.subscriptionCare.pausePresets` descriptor in `owned/settings-host.ts` with its packaged copy. Reconcile a customized descriptor with the packaged copy and preserve the local configuration selector, allowed choices and default. This also applies to starters that already applied the managed pause-preset migration. Startup still refuses empty or duplicate choices, a default outside the list, and a configured retention preset outside the allowed choices. Apply the native subscription-retention database forward before enabling `2_months` on a native host. No settings rows require changes.

- The starter reserves `owned/client/` for a replacement storefront and documents the shared client imports, cart draft, host link paths and fixture loop.
- Owned-client tests, specs and build configs can use Node and proof utilities. Browser source can import the shared cart and route types with `import type`. The unit owns its TypeScript project and test runner.

Migration: Upgrade replaces pristine managed files and installs the shared cart draft and browser import check. Reconcile customized managed checks with the browser and tooling rules in the installed “Own the client” guide. Keep the existing cart format and `OfferQuote` compatibility alias. Leave `owned/client/` outside both snapshots and update local agent instructions using that guide. If the starter import test refuses an amount calculator or a value that calls one, use host-supplied amounts and keep other imports on the entry's named allow-list. Declare a client build with `index.html` in the storefront proof configuration, or pass its output directory to `--static-root` for a one-off preview. Include an explicit body for fixture preview. No installed-policy step.

Stores can register their own actions and type their browser calls in owned files. Store actions share host admission and can request a bounded quote through the managed quote path. Fixture answers and create-command matchers live with the store's proof inputs.

Migration: Upgrade replaces pristine managed host, transport and proof files and installs the managed store operation adapter. Reconcile local changes reported as conflicts before applying. Keep any existing `owned/host-mount.ts` and `owned/operation-types.ts` bytes. Copy the empty templates from the target starter when you want to add operations and the files are absent. Restart and check `application.status` for the bound operations. Startup refuses invalid definitions, duplicate names and names outside the `store.*` namespace, with the path to the mount. No installed-policy step.

- The starter can mount a store-owned payment form and retry a failed load. Provider callbacks report the buyer's action. The order status comes from the payment authority.
- The payment rail accepts `csp` as an object whose directive values are arrays
  of HTTPS hosts. Startup refuses other shapes with `starter_csp_source_invalid`.
  Omit `csp` to use the default policy.
- Fixture mode uses `createFixtureBindings().paymentElement` for embedded payment forms, including card retry on the existing attempt. It removes the `starter_fixture_card_element_required` refusal. The store replaces provider confirmation errors with its generic refusal text.
- `client_action_pending_reload_return` checks settlement of the existing attempt through `settled_after_element_return`. The scenario returns `not_run` if the harness omits that outcome from its capabilities.
- Run the starter's `build:fixture` script before starting the fixture host. The fixture
  payment module builds separately from `dist`. Fixture mode can serve the
  default client build or a built client directory supplied with `--static-root`.

Migration: replace a pristine `owned/payment-rail.ts` with the new template. A store without that file keeps working without an embedded payment form until it adds one. Keep custom rail composition and optionally add `ownedPaymentElement` with a same-origin `modulePath` and the provider's `csp` sources. That browser module exports `paymentElement`, a `PaymentElementBinding`. Replace global-based browser integrations with the module. Startup refuses invalid module paths or CSP sources. No database or installed-policy step.

The starter now manages `vite.config.ts`. A differing local file triggers an upgrade conflict before any write. Move the local file aside, rerun the upgrade plan and apply, then reconcile your settings with the installed configuration.

For custom checkout markup and tests, use the `submit_payment` and `reload_payment_form` actions and the `payment_form_unavailable`, `payment_form_loading`, `payment_form_ready` and `payment_form_failed` states from `storefrontAnchor`. Fixture addresses use the same state names with the `checkout.` prefix.
Add labels for these names to exhaustive label maps declared with `satisfies Labels<…>`.

- The starter’s `states:sheet` script generates a fixture-mode contact sheet covering every named storefront state at 320 px and 1280 px (desktop). It reports coverage gaps as warnings and refuses hosts without the fixture marker.

Migration: If you customized `package.json`, add `"states:sheet": "node --experimental-strip-types browser/states-sheet.ts"` to `scripts`. The new managed file `browser/states-sheet.ts` arrives with the upgrade.

- `./lifecycle verify` reads local purchase continuation verdicts and reports host wiring, build freshness and sell status. Use `--app` to read a custom host composition.

- The neutral starter provides Zod input and result schemas for its buy path, sign-in and account read, actionable host admission responses, and a signed-in account fixture.

Migration: Upgrade installs the managed `shared/operation-types.ts` and replaces pristine client transport, admission and fixture files. Reconcile local changes to those files with the new overload, refusal fields and fixture binding. Keep client source in `owned/client/`, import the operation map from the shared path and restart with the upgraded package set before opening `account.signed_in`. Use the HTTP refusal's fix when a custom client fails admission. No installed-policy step.

## [1.5.1]

- Publishable on the npm `latest` dist-tag as `1.5.1`, from tag
  `openlup-core-v1.5.1`.

- The package README now opens with what Core gives a subscription-first store, summarizes what is new in 1.5.0, and has a sharper npm description and keywords. The adoption and starter guides no longer pin the demo store to an older release. No code, API or schema changes.

## [1.5.0]

- Publishable on the npm `latest` dist-tag as `1.5.0`, from tag
  `openlup-core-v1.5.0`.

- `openlup-context search` no longer reports a word that a declaration file mentions only in a comment as a declaration occurrence. A query such as `PostgreSQL enqueue transaction` now ranks the matching guide and package documentation above comment prose in unrelated declarations.

- The reader guide adds generated reference pages for storefront scenarios, the storefront verdict with each finding code's cause, fix and part at fault, and storefront capabilities.

- The reader guide adds a page on resuming one purchase across reloads and lost responses in your own browser UI: the identity roles, the controller's bindings, the answer classifiers, the snapshot in TypeScript and React, the anchor names, and how to prove the page and repair a red storefront verdict. The troubleshooting page lists the storefront proof codes.

- Filter `sqlAndSettingsDelta.portableAdvisories` in `openlup-context impact` to advisories whose `introducedIn` falls within the traversed upgrade window, and report `hiddenDormantSubpathsCount` when dormant new-domain subpaths are hidden.

- Add offline upgrade impact analysis (`openlup-context impact`), capability-aware upgrade verification (`openlup-context doctor`), idempotent `AGENTS.md` managed-block sync (`openlup-context agents-sync`), the `impact_openlup_upgrade` MCP tool, and the bundled upgrade skill at `skills/openlup-upgrade/SKILL.md`.

- `release-gates.json` gains `pack.upgrade`: versioned upgrade pages (`docs/guide/upgrade/v<version>.md`) form their own pack class with packed-byte, file and per-page caps, and no longer count toward `pack.guide`. The change is additive; the tarball totals still count every file.

### Starter application (examples/neutral-store)

- Each release set now commits its starter snapshot, and after publication its manifest and lock, under `examples/neutral-store/release-inputs/openlup-core-v<version>/` on the default branch. The adoption and starter guide pages name that directory.

- `./lifecycle origin` prints as JSON the starter version a store was extracted from, read from `.starter-origin.json`; a store without a readable record gets a refusal with its fix.

Migration: Upgrade replaces pristine `lifecycle.mjs`, `lifecycle-refusals.mjs` and `test/lifecycle.test.ts`. No installed-policy step.

- The starter's payment-status page shows a signed-in buyer's pending payment attempt as awaiting the payment authority when the page holds no recovery token and no continuation that admits the attempt, and keeps reading it within the existing re-read limits, so a later capture is shown without a reload. The page offers no control on that attempt, also when a continuation that showed the sandbox controls lapses while the page reads. `checkout.payment` `inspect` answers the order's own client in that case, for an initial checkout order only, with exactly the order reference, the attempt reference, its state, whether payment is blocked and `readerAuthority: 'customer'`. Every refusal on that path is the answer the caller got before. Settling still requires the token or the continuation, and a continuation refused for its order keeps its refusal.

Migration: pristine managed files are replaced. If apply reports local edits to `host/checkout-recovery.ts` or `client/pages/checkout.ts`, reconcile the signed-in client's attempt read and its view. No installed-policy step.

- The starter's payment-status page shows any pending payment attempt as awaiting the payment authority, with only the sandbox controls that settle that attempt and never a control that begins another one. Every status read of the page, the first load included, starts in the status re-read state machine: while an attempt is pending, the page reads again 4 seconds after each read finishes, at most 60 times, and stops when the order reaches a final status, when the host refuses a read, when the buyer hides or leaves the page, or when client navigation replaces it. When a re-read of a pending attempt already shown finds the payment read refused, the page shows the refusal and stops instead of offering the payment form. A new sandbox payment that the host refuses because an earlier attempt has no known outcome yet is shown as waiting for the payment outcome. After 60 readings or a refusal, a sandbox action on the same attempt is answered by one read and starts no new loop. The storefront proof's sandbox driver declares `pending` and `settled_after_pending`, settling the pending attempt through the existing `checkout.paymentSimulate`, so `reload_pending_attempt` is expected to pass. The pending-attempt browser journeys run in two groups of their own in `browser-groups.mjs`, so each group fits its command time limit and the checkout attempt quota.

Migration: pristine managed files are replaced. If apply reports local edits to `client/pages/checkout.ts` or `client/purchase.ts`, reconcile the view and re-read change; for `browser-groups.mjs`, keep your selections and add the two pending-attempt patterns before the remainder. No installed-policy step.

### Starter browser specs keep their first-request stubs installed

The starter's browser specs stub the first matching request through
`browser/route-stub.ts`, a route that stays installed and lets later requests
through, instead of an expiring `{ times }` route. Playwright can lose the
events of a request sent while an expiring route turns interception off, which
made a payment-status case time out intermittently. No product behaviour
changes.

Migration: Upgrade adds `examples/neutral-store/browser/route-stub.ts` and
replaces pristine copies of
`examples/neutral-store/browser/checkout-controller.spec.ts`,
`examples/neutral-store/browser/storefront-anchors.spec.ts`,
`examples/neutral-store/browser/native-operator.proof.ts` and
`examples/neutral-store/ownership.json`. A customised copy of any of these
files conflicts and is reconciled; a customised spec that still passes
`{ times }` keeps running unchanged. No installed-policy step.

- The starter gains the managed module `client/status-reread.ts`, one state machine that owns every status read of a page that polls a pending status: one read at a time, each bounded to 3 seconds, the next one 4 seconds after the previous read finished, at most 60 readings, and a stop on a final answer, a host refusal or disposal. It makes no request while the document is hidden: a `pageshow` that arrives while the document is still hidden starts nothing, and an owed read starts when the document becomes visible. `PageContext` gains `onDispose(callback)`, and the client router runs the outgoing page's disposers before it builds the next page. No page uses the module yet.

Migration: pristine managed files are replaced, and `client/status-reread.ts` and `test/status-reread.test.ts` are added. An owned page built on `PageContext` needs no change; a test or owned code that constructs a `PageContext` itself adds `onDispose`. If apply reports local edits to `client/main.ts` or `client/context.ts`, reconcile the disposer change. No installed-policy step.

- The starter gains the `proof:postgres` script (`./lifecycle proof postgres`), which proves the managed storefront pages against one disposable PostgreSQL database, and a managed runner spec `browser/storefront-runner.spec.ts`. The database browser recipe has eight groups: the storefront proof is group 6, installs only the proof file's configuration, and the remainder moves to group 7.

Migration: pristine managed files are replaced and the runner spec is added. Specs under `owned/browser/` now run in the database configuration. If apply reports local edits to `playwright.database.config.ts` or `browser-groups.mjs`, keep them aside, restore the installed files, rerun apply and reconcile. No installed-policy step.

- The starter gains the optional owned file `owned/storefront-proof.json`
  (configuration, width and routes of its storefront proof) and the managed
  proof kit `browser/storefront-proof-kit.ts`. Sandbox simulate buttons carry
  `data-starter-sandbox-outcome` and post the new operations
  `checkout.paymentSimulate` and `checkout.recoverySimulate`; the
  `action: "simulate"` form of `checkout.payment` and `checkout.recovery`
  still works in this release and retires later.

Migration: Pristine managed starter files are replaced, and the kit,
`shared/action-path.ts` and `test/storefront-proof-kit.test.ts` are added; upgrade never creates
`owned/storefront-proof.json`, and a store without it is proven with the
shipped values. If apply reports local edits to a managed file, keep them
aside, restore the file from the installed starter version, rerun apply and
reconcile. A customized payment page keeps the decline proof only if its
sandbox buttons carry the marker. The kit refuses, with four parts, a proof
file it cannot read (`starter_storefront_proof_file_unreadable`, including a
dangling link), with more than one or an unknown configuration, with an
adapter module, or with a shape the package parser refuses; host start is
unaffected. No
installed-policy step.
