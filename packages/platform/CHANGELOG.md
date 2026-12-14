# Changelog

Notable changes to this public-source workspace package are recorded here.
“Unreleased” means no npm version carries the change yet; immutable OpenLup
source previews may already ship some changes, and their release notes say
which. Stable APIs follow SemVer from 1.0.0; experimental symbols and test-support
subpaths retain their declared limits. This file keeps the current release and the two previous ones;
earlier releases are recorded verbatim in `packages/platform/CHANGELOG-HISTORY.md`
in the source repository.

## [Unreleased]

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-platform-v1.13.0`.

- `@openlup/platform/lifecycle`: Added `@experimental` storefront client DX guardrails (`createStorefrontEslintConfig` and associated types) for flagging accidental server/database/host/Node imports (`require()`, `import = require()`, dynamic `import(expr)`, Node environment reads), direct `/api/actions/*` `fetch()`/`Request`/`sendBeacon` calls, and minor-unit monetary arithmetic (`* 100`, `/ 100`, `* 0.01`, `/ 0.01`) across `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.mts`, while permitting `React.lazy`, third-party UI libraries, and ordinary UI math.

Migration: None required; all additions to `@openlup/platform/lifecycle` are additive `@experimental` exports.

- `@openlup/platform/payments` & `@openlup/platform/subscriptions`: Added `PaymentReadbackDiagnostic`, optional `PaymentReadbackEnvelope.diagnostic`, and `PaymentReadbackPort.read(..., { includeDiagnostic })`, plus widened `GovernedSubscriptionPolicyErrorCode` with `"subscription_disclosure_mismatch"` and added server-side expected disclosure text verification options to `assertSubscriptionDisclosure`.
- `@openlup/platform/storefront`: Updated `createQuoteSession` (require recurring consent whenever `recurringTotal` or `disclosures` are present regardless of `mode`, accept `tax_calculated_at_address`, and bound `validUntil === null` to a 15-minute session TTL), `evaluateSubscriptionActionAvailability` (fail closed on `skip` when `nowMs === null`, require `paymentMethodChargeable` before allowing `resume`), and `formatAmount` (derive default currency fraction digits cleanly even on invalid locale strings such as `JPY`/`KWD`).

Migration: Backward-compatible for callers; exhaustive switches over `GovernedSubscriptionPolicyErrorCode` should handle `"subscription_disclosure_mismatch"`.

- Native renewal retry scheduling shares one bounded batch between due retries, prepared-attempt readbacks and retained failure handoffs. If the batch has fewer slots than eligible work types, the leading type rotates across runs. A readback is reserved for its exact generation and provider attempts are correlated to the stored request before observation. The neutral starter's opt-in renewal diagnostics distinguish stalled work from an idle or disabled run without exposing provider payloads.

Migration: Apply the new native subscription retry queue forward before starting the updated renewal worker. Existing payment, retry and recovery receipts are unchanged. An older worker can still use the migrated schema after rollback.

- Native starter package edits acquire the same command-key lock as lifecycle commands before locking the subscription. A completed edit replays under verified ownership even after the active offer switches to the sized editor.
- The optional PostgreSQL apply scope in `createOfferDispatchedSubscriptionEditor` keeps ownership, historical receipt replay and new edit admission on one transaction. Existing non-PostgreSQL or custom dispatcher bindings can keep their existing composition.
- The experimental `pausePostgresSubscriptionAfterExhaustion` operation lets an authorized adoption host opt into pausing after the current native renewal exhausts its three-rung retry schedule. Existing renewal and dunning behavior stays in effect unless the host calls it.

- Escalate crashed or structurally unrecoverable prepared retry attempts past
  the configured timeout out of the 30-second readback loop with an explicit
  actionable status (`prepared_timeout_escalated`) and callback alert, while
  preserving `prepared` as an irreversible dispatch fence.
- Bound stock-wait candidate selection and stale-case cleanup cursor scans with
  `LIMIT`, and restrict scheduled renewal provider method loading to due
  subscriptions and active retry/stock-wait obligations.

Migration: Apply `20261207140006_subscription_retry_prepared_escalation_and_stock_wait_bounds.sql`
before starting the updated native subscription job.

- Bound native renewal stock-wait selection and stale-case cleanup by the
  configured batch size on each pass. A busy wait is left eligible for a later
  run so other stock waits and normal due renewals can progress.

Migration: Apply `20261207140005_subscription_stock_wait_job_limits.sql` before
starting the updated native subscription job.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-platform-v1.12.0`.

- Promote `@openlup/platform/storefront` display-amount (`DisplayAmount`, `toDisplayAmount`, `displayAmountSchema`, `formatAmount`, `formatDecimalAmount`, `toReportingNumber`), quote (`QuoteView`, `projectQuoteView`, `quoteViewSchema`, `QuoteDisclosure`, `QuoteDisclosureKind`, `QuoteNotAcceptableReason`, `createQuoteSession`, `QuoteSession`, `QuoteSessionBindings`, `QuoteSessionSnapshot`), and subscription action availability (`evaluateSubscriptionActionAvailability`, `subscriptionFactsSchema`, `SubscriptionFacts`, `SubscriptionActionPolicy`, `SubscriptionActionAvailability`, `SubscriptionLifecycleStatus`, `SubscriptionActionName`) exports, along with `productWithOffersLd` (`ProductOfferFacts`, `UnitPriceSpecificationLd`, `ProductOfferLd`) in `@openlup/platform/marketing`, from experimental to stable.

Migration: None required; existing imports and call sites remain source- and runtime-compatible.

- `@openlup/platform`: Added `openlup settings diff`, CLI-only `openlup settings apply` (`--dry-run`, `--expected-revision`, and `--export-sql --rail native|managed`), `--database-url-file <path>`, and `openlup settings check --all-configurations` backed by a unified 19-key installed-settings registry with `pg_catalog` rail probing, `FOR UPDATE` + revision-reuse/CAS guards, savepoint-isolated `diff` reads, and kill-switch protection (`operational_control_forbidden`), while keeping `openlup settings mcp` strictly read-only. Added `@experimental` type export `SettingWriter` (`@openlup/platform/operations/server`), plus six documented refusal codes.

Migration: All `@openlup/platform/operations/server` additions (`SettingWriter`, `writers`, `diff`, `apply`, `--database-url-file`, and `check --all-configurations`) are backward-compatible; existing `runSettingsCommand` and `SettingsAppBindings` callers require no code changes (`Before: import type { SettingDescriptor } from "../contracts/settings.js";` -> `After: import type { SettingDescriptor, SettingRefusal } from "../contracts/settings.js";` in `operations-server.api.md`).

- `@openlup/platform`: Added `@experimental` settings binding helpers `defineAppSetting` and `bindInstalledSettings` (`@openlup/platform/operations/server`), added `@experimental` `taxDeferralCapMs` override on `AutomaticRenewalRunDeps` (`@openlup/platform/subscriptions`), widened `SubscriptionSaveOfferPresentation` pause presets with `"2_months"` (`@openlup/platform/subscriptions/contracts` and `createPostgresSubscriptionSaveOfferAcceptor`), and catalogued `subscriptions.renewalTaxDeferralCapHours` and `identity.operatorInvitationTtlSeconds` in `settings-catalog.json`.

Migration: All additions are backward-compatible. Consumers switching exhaustively over `SubscriptionSaveOfferPresentation` `pausePreset` (`Before: "2_weeks" | "1_month" | "indefinite"`; `After: "2_weeks" | "1_month" | "2_months" | "indefinite"`) should handle `"2_months"` (`{ unit: "days", value: 61 }`); existing `AutomaticRenewalRunDeps` and `SettingsAppBindings` callers require no changes.

- Admit optional declared channel widths alongside tier-required widths when
  evaluating storefront readiness verdicts in `evaluateStorefrontFlow`, while
  keeping unsupported widths refused and preserving planted-defect reporting for
  admitted optional widths.

Migration: None required; existing `postgres_sandbox` verdict sets continue to
require `1280px`, and supplying additional `320px` verdicts now validates cleanly
without spurious width-incompatibility findings.

- Add the experimental `evaluateStorefrontPublishGate` verifier on
  `@openlup/platform/lifecycle` to evaluate externally collected browser
  proof verdicts against expected build digests, `ci` build provenance,
  default zero-adapter observation, and package-owned database observers.

Migration: None. Additive experimental export `evaluateStorefrontPublishGate`
plus its input, finding, and report types on `@openlup/platform/lifecycle`.

## [1.11.0]

- Publishable on the npm `latest` dist-tag as `1.11.0`, from tag
  `openlup-platform-v1.11.0`.

### Account timeline states, storefront anchors and decimal offer formatting

- Added canonical account `action` and `state` members to `storefrontAnchor` and registered `account.renewal_upcoming`, `account.renewal_refused`, `account.repaired`, and `account.delivery_late` fixture states in `@openlup/platform/storefront/testing`.
- Extended `createFixtureBindings().readAccount(...)` to cover all `account.*` fixture states.
- Added `@experimental` `formatDecimalAmount(amount)` to `@openlup/platform/storefront`, added `SubscriptionLifecycleStatus` and `SubscriptionActionName` open union types plus `subscriptionFactsSchema.safeParse`, and changed `createQuoteSession().getSnapshot()` from applying expiry in place to returning a pure projection: for an expired quote it returns the expired view without evicting the cached quote, clearing the reviewed fingerprint or changing the session's state, while `checkExpiry()` (and the accept and submit paths that call it) still applies expiry.

Migration: All additions and open unions are backward-compatible. Consumers switching exhaustively over `storefrontAnchor.action` / `storefrontAnchor.state` should cover the added account members, and callers replacing explicit `string` annotations on `SubscriptionFacts.status` or `evaluateSubscriptionActionAvailability` may widen from `string` to `SubscriptionLifecycleStatus` / `SubscriptionActionName` (`"..." | (string & {})`). Before: `readonly status: string` and `action: string`; after: `readonly status: SubscriptionLifecycleStatus` and `action: SubscriptionActionName`. `getSnapshot()` on `createQuoteSession` is experimental; callers that relied on it to expire the session (the 1.10.0 behaviour) should call `checkExpiry()` explicitly.

### Hosted renewal refuses a stale due selection

- Refuse a stale hosted renewal selection before any write. `HostedRenewalDue`
  gains the optional `retryAttempt`: the retry generation the due reader
  selected (`0` for a term's first attempt, `N` for a selection whose rung-`N`
  retry is due). When it is present, `executeRenewalCycle` and
  `recordRenewalPreflightBlock` compare it with the cycle snapshot's
  `retryAttempt` right after `buildCycleSnapshots` and, on any mismatch, return
  `skipped` with the new exported reason `RENEWAL_SELECTION_STALE_REASON`
  (`renewal_selection_stale`) before creating an order, reserving stock,
  creating an intent, preparing an attempt or recording a failure. This
  closes a window in which a provider decline applied between due selection and
  the snapshot read advanced the generation and let the mechanism prepare the
  next dunning rung before its `next_retry_at`. The result carries the current
  `retryAttempt` and no cycle, order or intent ids; the next due selection reads
  the cycle at its current generation.

Migration: None required; the field is optional and additive, so a due reader
that omits it keeps the previous behavior without the guard. A hosted due reader
that selects `retry_scheduled` cycles should set `retryAttempt` to the cycle's
`retry_attempt` from the same read that selected the row (omit the field rather
than passing `null`, which always refuses), and treat
`renewal_selection_stale` as an expected non-error skip (no failure record, no
quarantine). No SQL migration.

### Settings catalogue and settings MCP teardown

- Refresh the stale `cap` reasons of `shipping.addressRegions`,
  `subscriptions.customPauseDurations` and `pricing.salesChannels`, add
  `market.minimumProductPayableMinor` (`COMMERCE_MIN_PRODUCT_PAYABLE_MINOR`) to
  the packaged settings catalogue, add a built-in connected `show` reader and
  validator for `subscriber_winback_policy`, and harden `openlup settings mcp`
  subprocess teardown so detached `settings-mcp-tool` process groups are
  reaped on `SIGINT`, `SIGTERM`, EOF or stdout overflow.

Migration: None required. The catalogue entry documents a setting that already
existed (`COMMERCE_MIN_PRODUCT_PAYABLE_MINOR` and its `public.commerce_settings`
mirror); no setting's meaning or default changes. No SQL migration.

### Internal refactors

- Internal refactors share the PostgreSQL transaction lifecycle and break internal
  import cycles between subscription entry modules. They change no export: the API snapshots differ
  only by the additions listed in the upgrade page.
