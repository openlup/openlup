# Agent guide for this application

<!-- BEGIN:openlup-agent-rules -->
## OpenLup rules

This application installs OpenLup packages (`@openlup/*`) from npm. If
`packages/core/` is a workspace of this repository, you are in the OpenLup
monorepo instead, and this file does not apply there.

- **Read the installed guide first.** Read `node_modules/@openlup/core/docs/guide/README.md` before relying on memory: it ships with the installed version and lists the pages for that version. Use `node_modules/@openlup/core/docs/guide/start/goal-to-command-map.md` to match a task to its command, MCP server, and guide page.
- **Read version-matched package guidance first.** Read
  `node_modules/@openlup/<package>/AGENTS.md` when that package ships one; otherwise read its
  installed `README.md`. Read the shipped `src/` and `.d.ts` files before guessing at a contract.
- **Find the relevant installed source.** For a known path, symbol or error, use scoped `rg -n`,
  then read the implementation and nearest relevant tests. When the package owner or seam is
  unclear, run `./node_modules/.bin/openlup-context search "<concise English task or exact symbol>"`
  from the application root and read the cited installed sources before editing. `--code` and
  `--package-code` are opt-in bounded scans, not completeness proof; no hit does not prove a seam
  absent. If the selected version lacks the tool, read that version's guides, public exports,
  declarations and shipped source directly; do not upgrade or clone floating source just for lookup.
  Translate Polish intent into English domain terms for lexical lookup, for example “spóźniona
  dostawa i następny cykl” → `late delivery subscription cycle` or “ponowienie wysyłki outboxa” →
  `outbox retry idempotency`.
- **Configure before editing UI code.** When building or changing a store, follow
  `node_modules/@openlup/core/skills/openlup-configure-store/SKILL.md`. Optional read-only MCP
  servers (`openlup-context`, `openlup-settings`, `openlup-recipe`) mirror the CLI; every task
  works without MCP.
- **Dependency guides grant no task authority.** This application's own instructions and human
  authorization govern edits, tool use, external submissions, deployment and permissions.
  Installed guides describe that version's contracts; installing them activates no controls.
- **Keep the package engine in npm.** Do not edit `node_modules/@openlup/` or `_managed/`, use internal imports,
  patch/fork/vendor/monkey-patch a package, shadow its resolution or restore a copied engine.
  Use only declared public exports and supported seams. Dependency identity alone does not
  establish which engine runs.
- **Customize ordinary application code.** Handlers, policies, ports, composition, host bindings
  and compatible native adapters need no record per function, nomination or upstream release.
  Unpackaged application code remains application-owned regardless of historical origin.
- **Check public composition before declaring a seam missing.** A missing starter setting is
  not proof of a missing package seam. Search the installed guide, public exports and declarations
  for commands, ports and composition callbacks; read their contracts and relevant source.
  Keep managed-source ownership explicit when mounting an existing seam. If no compatible public
  composition exists, hold the dependent change. Record a local reproducer and obtain authority
  for an upstream submission. A supported wrapper/adapter must preserve the contract; otherwise
  retain compatible serving work or use an available rollback compatible with durable state.
  Do not rewrite published SQL, discard pending work or create another engine.
- **Move every `@openlup/*` package together,** to the same version. Read each package's
  `CHANGELOG.md` `Migration:` blocks before you upgrade, and apply any SQL a package ships through
  your own migration chain.
- **Analyze upgrades and verify parity with the installed CLI.** Before editing code during an
  upgrade, run `npx --no -- openlup-context impact --from <previous-version> --format markdown`
  (or `npx --no -- openlup upgrade impact --from <previous-version>`) and follow the bundled skill
  at `node_modules/@openlup/core/skills/openlup-upgrade/SKILL.md`. After updating pins, run
  `npx --no -- openlup-context doctor` (or `npx --no -- openlup doctor`) and refresh this managed
  block with `npx --no -- openlup-context agents-sync` (or `npx --no -- openlup agents sync`).
- **Run the readiness check before deploying,** once an installed package provides it. It names
  every unwired port, unhandled event or missing schema object.
- **Compare actual bindings at first adoption and upgrade.** Include current producer/schema/
  policy drift outside extracted files, selected artifact provenance/integrity, pending work,
  fencing and durable effects. Refresh identities and admission; API equality alone is not proof.
- **Keep explicitly nominated extensions visible.** Use a stable source-local case ID, real
  adopted anchor, intended destination and behavioral witness; an absent destination creates no
  dependency. Reconcile before/after cases, including moved/deleted and disabled bindings, at a
  relevant adoption. Record `full`, `partial`, `retained` or `hold` in existing adoption evidence;
  preserve distinct native effects and unfinished obligations. Reference unaffected dispositions
  after checking binding, capability, behavior/SQL, shared-kernel and dependency impact.
- **Review marker removals on ordinary changes too.** Even without a pin change, move an open
  case's same-ID marker to its surviving binding or settle it with evidence in that change.
  Merged upstream code does not by itself authorize deletion. The selected public adopter kit
  explains the comment convention and dispositions; it installs no automatic semantic detector.
- **OpenLup's contributor process is not yours.** Its worktrees, sign-off, native review and
  release authority apply only inside the OpenLup monorepo.
- **Your brand, copy, catalogue, local policy and provider choices** live in this application,
  never in an installed package.
<!-- END:openlup-agent-rules -->

## This application

- **Keep customization in owned paths.** Use `node_modules/@openlup/core/docs/guide/how-to/build/own-the-client.md` for whole-page changes. Keep store-specific rules outside the marked block above.
- **Plan a starter upgrade before changing files.** Run `./lifecycle upgrade --to <version> --plan` and follow `node_modules/@openlup/core/docs/guide/upgrade/application-files.md`.
- **Place a bundle on a product page.** With selection v2 and `offer.bundleOffers` in
  `owned/store.config.ts`, add `productBundleCodes?(sku: string): readonly string[]` to
  `CustomizationFragments` in `owned/fragments.ts`. Implement it on `fragments` with the
  configured codes for that SKU and `[]` elsewhere. Use the managed cart and checkout.
  Buy from `/products/<slug>` at 320 and 1280 px. Select `?sku=` for variants.

To create the owner's store from a description, write one brief and run
`./lifecycle up --brief brief.json`. Read
`node_modules/@openlup/core/docs/guide/start/store-from-a-brief.md` for a complete
example. When the command refuses the brief, correct what each finding
names and run it again. Ask the owner for missing facts, such as prices. Do not
invent health claims.
The command writes `owned/brief.ts`, so change the brief instead of that file.
In the full layout `owned/brief-store.ts` turns it into the configuration, in the
skeleton `owned/store.config.ts` does.
In a store from a brief, change brand, texts, images, colors and delivery prices in
the brief and repeat the command. The first row of the table below is then only for
a setting that the brief does not have. `npm run settings -- show <key>` gives the
place of a setting and the form of its value. Where a guide names an `offer` field in
`owned/store.config.ts`, edit the function `storeFromBrief` in such a store.

Read `mode` in `owned/store.config.ts` first. In a store from a brief it is
`store.mode` in `owned/brief.ts`. It sets the limits below. It gives
no permission of its own: deploying still needs the owner's request.

**`mode: 'demo'`, or an earlier configuration with `legal.demoOnly: true`**

This application is an unpublished local demonstration. It has no authority to
publish, deploy, use credentials or create paid resources. Its fictional data
must never be connected to a customer environment by changing a URL.

**`mode: 'test_store'`**

The owner may deploy this store. Use only test keys. Send e-mail only to
approved test recipients. Never change `mode`. Never point the store at another
database by editing an address. Do not edit the database comment.

**`mode: 'live'`**

This mode is not available in this version.

Prepare the selected artifacts and dependencies as described in `node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md`.
For the local UI edit loop, run `npm run dev` and refresh the browser after a
successful build or host restart. See `node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md` for supported platforms
and limits. `npm run build` then `npm start` remains the ordinary one-shot preview.

| Task | Application-relative route | Existing verification route |
| --- | --- | --- |
| Brand, copy, media, offer or cadence | `owned/store.config.ts`, `owned/copy.ts`, `public/media/`; start at `node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md` | `npm test`, `npm run typecheck`, `npm run build`; add new media to `ownership.json` |
| Languages and default | `market.locales` and `market.defaultLocale` from `owned/market.config.ts`, composed in `owned/store.config.ts`; supply every configured locale in owned copy | `test/locales.test.ts`; startup names missing copy keys/locales and refuses unsupported locales (currently only `en` and `pl`) |
| Product, offer or checkout presentation | The fragments in `owned/fragments.ts` | Typecheck and build, then relevant browser proof |
| Edit cutoff for new subscriptions | `subscriptionCreation.editWindowHours` in `owned/store.config.ts` (default 72, integer 1–720) | `test/subscription-creation.test.ts`; startup code `starter_subscription_creation_invalid`; frozen on new rows, existing subscriptions unchanged |
| Subscription cadence, SKU and quantity admission | `subscriptionOffers` in `owned/store.config.ts`; `shared/policy.ts` owns the typed set/range helper | `test/subscription-offer.test.ts`, `test/offer.test.ts`, editor and checkout witnesses; keep managed files unchanged |
| Shipping rate or carrier quote composition | `owned/quote-shipping.ts`; public `resolveQuoteShippingPromotions` hook, not the administrative `ShippingRateDataPort` | `test/quote-shipping.test.ts`: pinned demonstration and zero-I/O resolver refusal. Set independent store totals in `owned/commerce-expectations.json` and run `./lifecycle browser browser/commerce-expectations.spec.ts`; keep host composition and shared configuration managed |
| Payment provider rail and two-channel CSP | `owned/payment-rail.ts` (`createOwnedPaymentRail`, `ownedPaymentElement`, `recipeCspToPaymentElementCsp`); keep `owned/host-policy.json` closed to `script-src` and `frame-src` | `owned/payment-rail.test.ts`, `test/payment-webhook-tax.test.ts`: strict HTTPS CSP allowlist (`scriptSrc`, `styleSrc`, `frameSrc`, `childSrc`, `connectSrc`, `imgSrc`), immutable `frame-ancestors 'none'; base-uri 'none'; form-action 'self'` |
| Fulfillment, email, tax and invoicing provider seams | `owned/fulfillment-adapter.ts`, `owned/email-transport.ts`, `owned/invoice-provider.ts`, `owned/tax-adapter.ts` (all default to zero-credential sandbox mode). The host calls only the tax seam and the test email sender. A provider mounted on the fulfillment, email transport or invoicing seam stops startup with a database, with a refusal that names the seam, such as `starter_email_provider_unused`. A preview without a database does not compose providers | `owned/fulfillment-adapter.test.ts`, `owned/email-transport.test.ts`, `owned/invoice-provider.test.ts`, `owned/tax-adapter.test.ts`, `test/import-boundary.test.ts` |
| Local saved-address postal and phone format | `savedAddressValidation` in `owned/acquisition-policy.ts`, imported by the host outside `StoreConfig` | `test/e4-oms.test.ts`; effect-free `local` callbacks apply only to the configured local country; throws refuse the field with its policy message |
| Cancellation offers and retry timing | `owned/renewal.config.ts`, composed in `owned/store.config.ts`; see the installed starter guide's business-configuration convention | `test/renewal.test.ts`; startup refuses unknown retention reason keys/kinds (`starter_retention_configuration_invalid`) and retry ladders other than three rungs (`starter_database_retry_budget`); provider-recorded failures retain SQL timing |
| Account actions and pause presets | `subscriptionCare.actions` and `pausePresets: choice(default, ...allowed)` in `owned/renewal.config.ts` | `test/renewal.test.ts`; named startup refusals for invalid lists/choices; UI and fresh command admission share the input, completed receipts replay before current membership; keep host and account page managed |
| Post-renewal policy, including pause after exhausted retries | `owned/renewal-policy.ts`; compose public `isDunningLadderExhausted` and `createPostgresSubscriptionCommands` as described in the installed subscriptions guide | `test/renewal-policy.test.ts` for the default and ladder; real PostgreSQL for lock/recheck, command replay and refusal rollback; keep `host/renewal-job.ts` and `host/scheduled-renewal.ts` managed |
| New route or whole-page change | `owned/client/`, created by `./lifecycle scaffold client` (`main.tsx`, `entry-server.tsx`, `storefront-views.tsx`, `cart.tsx`, `configurator.tsx`, `checkout.tsx`, `payment-status.tsx`, `recovery.tsx`, `account.tsx`, `auth.tsx`, `payment-repair.tsx`, `terms.tsx`); customize layout tokens in `owned/client/src/style.css` following the [buyer quality bar](docs/customization.md#buyer-quality-bar). SSR renders `/`, `/products`, `/products/:slug`, `/terms`, and `404` while keeping `/cart`, `/build-your-box`, `/checkout`, `/account`, `/auth/*`, `/account/payment/recover`, and `/admin` isolated. See `node_modules/@openlup/core/docs/guide/how-to/build/own-the-client.md`. | `npm test` checks client imports. Run `npm ci` at the application root, then scaffold and run `npm run proof:fixture`. |
| Storefront proof inputs | `owned/storefront-proof.json` | Keep configuration, route and selection inputs current. Run `npm run proof:fixture`. |
| Owned client fixture loop | `npm run dev -- --data-mode fixture` | List entry states with `./lifecycle preview --states --json`. Open their addresses on the development origin. |
| Unavailable action or integration error | `docs/limits.md`, `host/bindings.ts`, relevant composition and installed package contract | Follow the existing witness in [proof guidance](docs/proof.md); do not invent a success |

The configuration is one typed input, and `shared/offer.ts` is the single
application cart validator used by browser and host. Subscription offers also
drive editor choices and the public effect-free admission callback. Defaults
and recommendations grant no admission; every resulting base/add-on line must
match an explicit SKU rule. Reinstall the demonstration after changing its
servicing minimum, then restart; admission refuses installed-minimum drift. Do not add a second
server-only or browser-only commercial rule. Public package engines still own
order, payment and subscription truth.

Startup refuses `offer.maxUnits > 100` or per-SKU quantity maxima above 99 with
`starter_units_above_representation`; combined base/add-on line allowances above
50 refuse with `starter_lines_above_representation`. Keep owned limits within
these representation bounds; narrowing them preserves completed receipt replay.

Read `ownership.json` before upgrading. Keep source for a replacement client in
`owned/client/`. The store maintains its builds, routes and compatibility, and
the upgrade leaves that directory untouched.

Visible refusal is intentional; never fabricate a success or turn a local fixture
into an engine. The purchase, subscription, destination and upgrade witnesses must
actually run against the selected installed artifacts before completion is claimed.
The default `test:browser` setup does not prove a successful persisted purchase; see
[proof guidance](docs/proof.md). `./lifecycle verify` and `./lifecycle upgrade` depend
on the installed CLI and explicit inputs and may refuse.

Own renewal stock priority in `inventory.renewalProtection` in
`owned/store.config.ts`: exactly `revision` (nonblank) and `renewalProtectionDays`
(integer 1..3660). The demo uses revision `starter-1` and 14 days. The explicit
installation step installs it; start only reads and refuses
`starter_installed_policy_drift` on revision or value mismatch. Apply the native
policy migration and deliberately install a changed policy before restarting.
New-purchase requests must use the installed horizon and cannot waive protection.

### Investigate renewal shortages

In the operator portal open Settings or read `operator.catalogStockList` with
`{"page":1}` as an active operator. The native response shows the installed
`waiting.protectionDays` and 25 waiting cycles per page. For each SKU compare
the last warehouse observation, hard reservations and remaining renewal demand
within that horizon. Use `availableQuantity` for new purchases. Other channels
can also consume availability. Missing and stale observations need a fresh
warehouse sync before a shortage can be confirmed.

Use the SKU link to compare each cycle's last checked deficit with current stock.
Inspect the customer subscription for independent blocks. After replenishment,
let the configured stock-wait worker recheck the original cycle and refresh from
page one. Leaving the queue alone does not establish payment or delivery.
Never recreate the reservation, charge or reminder from this report.
For `operator_stock_unavailable`, check runtime access to inventory, policy and
stock-wait reads, then repeat the same request. The fixture omits waiting data.

## Catalogue tasks

Run commands from the application root. Resolve guide anchors from
`node_modules/@openlup/core/docs/guide/` and read the recipe before editing.
After each change, run `npm run typecheck` (exit 0).

| Goal | Edit | Read only | Commands and expected results | Installed guide anchor |
| --- | --- | --- | --- | --- |
| Add a product type with a content rule | `owned/catalogue.ts`: add a separate pack with `validateContent` and a draft fixture in its `catalogueConformance` export. | `host/editor-catalogue.ts`, `installation/install.ts` | Run `npm run --silent catalogue:check:source` with valid content (exit 0), then invalid content (exit 1 with the field and code). Restore valid content and rerun (exit 0). For the existing installed type, use `example` and `get` on `operator.catalogDrafts` to read the installed type and saved draft, then replay the original Save body and key with the same operator. | `how-to/extend/catalogue-extension.md#new-vertical`, `how-to/build/customize-the-starter.md#change-a-product-rule` |
| Save the first SKU of a product | Administrator → Catalogue drafts → New product | `client/pages/product-draft.ts`, `host/catalogue-form.ts` | Select the installed size, unit and default tax category. Save, reopen by draft ID and preview the saved revision. After interruption, read `operator.catalogDrafts` with `{ action: "get", draftId }` before retrying. Approval requires a human administrator. | `how-to/build/customize-the-starter.md#save-a-first-variant-from-the-operator-panel` |
| Publish a saved catalogue draft (prepare, approve, publish, recover a lost response, read back) | Saved draft in the operator workflow | `client/api.ts`, `shared/api.ts`, `.starter-origin.json` | Run `./lifecycle up` (exit 0). POST `get` and `prepare` to `operator.catalogDrafts`. POST `approve`, `publish`, then `receipt` if the response was lost, to `operator.catalogPublication`. Replay the original publish and POST `exact` with the receipt head and cursor, then `current` with the product ID (HTTP 200 for success). | `how-to/build/customize-the-starter.md#publish-a-saved-catalogue-draft` |
| Correct a refused price-list input | Supplied draft JSON or the saved draft. Set `priceListId` and a fresh price operation `commandKey`. When changing lists, set `expected.entryId` and `expected.unitPriceMinor` from the SKU's current one-time base price on the destination list, using `null` for both when there is no current entry, and resolve any pending base price there before publishing. | `owned/demo-seed.ts` for `buildDemoSeed(config).priceLists[0].id` in the selected configuration | POST `prepare` to `operator.catalogDrafts` first. Read `value.issues` for `price_list_not_found` or `price_list_not_active` at each affected `skus.<i>.priceOperations.<j>.priceListId` (zero-based). Publish refuses these lists and returns the code, with `path` and `subject` for `price_list_not_found`. Save corrections with `revise` there and repeat `prepare` until `value.issues` is empty, even if the structural outcome is `staged`. Then `approve`, `publish` with a fresh `Idempotency-Key` and read back with `exact` and `current` on `operator.catalogPublication`. | `how-to/build/customize-the-starter.md#correct-a-price-list-refusal` |

Use the signed-in administrator for draft and publication actions. Send `POST /api/actions/<operation>` with the recipe's JSON, matching `Origin`, `X-Starter-Request: 1`, `Content-Type: application/json` and `Idempotency-Key`. Send `{}` to `application.status` to check bindings. For receipt lookup, put the original publish key in the body and use a fresh header key. For publish replay, keep the original administrator, body and header key.
If an unlisted SKU should stay unavailable, POST its one-time cart to `offer.validate` and expect `unknown_sku`. If a binding is unavailable, report it and preserve the authored inputs.

## Change a business setting

From the starter application root, run `npm --silent run settings -- list` to find the
key by goal. For example, run
`npm --silent run settings -- list --goal "renewal stock protection horizon"`, then
`npm --silent run settings -- show inventory_renewal_protection --json`. Check the
owner, allowed values, effect and frozen records before changing configuration.
Try `npm --silent run settings -- list --goal "payment retry policy"` or
`npm --silent run settings -- list --goal "flat shipping"`.
The `--silent` flag keeps npm's banner out of JSON output.
See `node_modules/@openlup/core/docs/guide/how-to/operate/configure-settings.md` for the read path and refusal guidance.

For a value change, a `checked` result from `npm --silent run settings -- check --configuration <id>` and a passing `npm run typecheck` are enough. Skip the full test run and build for the setting itself.

`npm --silent run settings -- mcp` starts a read-only MCP server with the same operations. See “Use the settings server from an MCP client” in the installed guide above.

Before changing renewal stock protection, run a connected, read-only preview.

```sh
PROJECT=$( (cd .context && cat compose-project) 2>/dev/null) && [ -n "$PROJECT" ] ||
  { printf '%s\n' 'Run ./lifecycle up first.' >&2; exit 1; }
docker compose --project-name "$PROJECT" exec -T application ./lifecycle settings show inventory_renewal_protection --json
docker compose --project-name "$PROJECT" exec -T application ./lifecycle settings preview inventory_renewal_protection --configuration "$CONFIGURATION" --value "$POLICY_JSON" --sku "$SKU" --json
```

Use the store's configuration and SKU. Read the effect, uncertainty and any
remediation before using the documented installation change mechanism.

## Inspect and compose background jobs

Run read-only job discovery before editing schedules, outbox handlers, or lease wiring:

```sh
npx --no -- openlup jobs list --json
npx --no -- openlup jobs show subscription-renewal --json
npx --no -- openlup jobs explain cron_cadence_quantized --json
```

When you compose store and custom jobs via `composeStoreJobs` (`@openlup/platform/composition`), pass an application-owned inspection module exporting `createJobsInput()` via `--app <module>` to `npx --no -- openlup jobs doctor --app <module> --json`, pass `storeJobs.jobs` through `createNodeHost({ scheduledJobs })` (or project `ScheduledJobDeclaration[]` entries with `projectCronManifest(storeJobs)` for `serveNode({ schedulerJobs, scheduledJobHandlers })`). See `node_modules/@openlup/core/docs/guide/how-to/operate/background-jobs.md`, `node_modules/@openlup/core/docs/guide/how-to/operate/jobs-catalogue.md`, and `node_modules/@openlup/core/docs/guide/how-to/operate/self-host.md#select-background-work`.
