# Changelog history

Status: historical record, 2026-11-11.

Releases moved verbatim out of the packed `CHANGELOG.md`, which keeps the current release and the two previous ones.

## [1.3.0]

- Publishable on the npm `latest` dist-tag as `1.3.0`, from tag
  `openlup-core-v1.3.0`.

### Compatibility exception

This minor release tightens native payment settlement outside the SemVer promise.

- (a) Contract: success results of custom payment reconciliation readbacks, native renewal bindings and native webhook adapters. Action: return the provider-collected amount and currency (`amountMinor` and `currency` in readbacks, `observedMoney` in renewals) with `capturedAmountBasis: "provider_capture_v1"`; on webhook evidence, keep the basis outside the event fingerprint.
  Behaviour is specified by “records the exact amount and provenance of a %s readback before settling” and “makes replay fingerprints independent of receipt time and never invents provider occurrence time”.
- (b) Contract: amount selection in `@openlup/platform/payments/stripe` and `@openlup/platform/payments/tpay`. Action: before settling, retrying or invoicing, review readbacks flagged `provider_amount_mismatch` and webhooks answered with HTTP 409 and reason `provider_amount_mismatch`.
  Behaviour is specified by “keeps a provider success with zero collected money out of capture readback”, “records a provider success with conflicting %s without settling native payment”, “records and refuses a signed success with conflicting collected amount %s on each delivery” and “acknowledges a completed legacy receipt for $object”.
- (c) Contract: replay of completed 1.2.0 native reconciliations. Action: replay with the original key and evidence.
  Behaviour is specified by “records the exact amount and provenance of a %s readback before settling”.
- (d) Contract: native late captures on a cancelled intent or a cancelled or expired order. Action: find them with `captureReviewRequired` or `readCaptureReview`, and resolve the transaction with the provider before charging again.
  Behaviour is specified by “retains a %s order's late %s capture without paying it”.

If your legacy cart reminder job runs under its own database role, run this
grant as the database owner once after applying the reminder episode pin
migration. Replace `cart_runtime` with the role that runs the job.

```sql
GRANT EXECUTE ON FUNCTION public.commerce_enqueue_abandoned_cart_reminder_episodes(integer) TO cart_runtime;
```

The job reports `checkout_recovery_cart_runtime_grant_required` and supplies
the command for its role if the grant is missing. The built-in runtime role
already has the grant.

Apply the checkout recovery reminder guard and episode pin migrations before
using the target installer. Pinned episodes keep their timing and are exempt
from the schedule-change guard. An older pending checkout order with a wave
and no pin blocks a change regardless of age with
`checkout_recovery_schedule_change_blocked_open_episodes`.
The same refusal applies to an unpinned pending abandoned cart with a wave, a
valid draft receipt and no settlement intent. Keep the current schedule until
the blocking orders close or their carts stop qualifying.

Changed installs and reminder producers at `REPEATABLE READ` or `SERIALIZABLE`
refuse with `checkout_recovery_schedule_isolation_unsupported`. With an installed
schedule, a compacted checkout wave consumes both stages and the later stage
is skipped. With no schedule installed, historical hours identify its stage.

### Fixed

- Rank installed reader-guide recipes and upgrade narrative sections above generated `### \`packages/*/api/*.api.md\`` diff blocks in `openlup-context search`, cap repeated API-report diff matches to one per upgrade file unless `.api.md` is queried explicitly, match `PascalCase` and `UPPER_SNAKE_CASE` declaration symbols in multi-word queries, and raise the per-package declaration and source scan limit from 1,200 to 2,000 files.

Migration: This search-ranking change does not alter result shapes, CLI flags, package runtime or SQL. The declaration and source scans report `scans[].fileLimit` of `2000`.

- Improve `openlup-context search` to resolve exact exported symbols directly to their declared public package subpath via installed `package.json#exports` declaration entrypoints while keeping non-entrypoint declaration occurrences clearly marked unverified.
- Scope `@openlup/core` `.api.md` declaration snapshots to each subpath's own directory and explicit re-exports without changing any exported runtime or type symbol.

Migration: No application changes required. Snapshot scoping does not alter public exports. It removes cross-subpath duplicates from generated `.api.md` snapshots.

- Add machine-readable `FULFILLMENT_STATUS_EFFECTS` and `FulfillmentStatusEffect` to `@openlup/core/fulfillment` alongside the unchanged `FULFILLMENT_STATUS_MAP`, exposing domain stock, handover, notification, tracking, and off-track flags without UI prose or locale keys.

- Improve `openlup-context` search ergonomics and determinism:
  - Traverse declaration, application, and package-source directories in deterministic lexicographic order so bounded scans produce identical results across filesystems.
  - Add configurable result limits (`1..50`, default `8`) via `--limit <n>` / `--limit=<n>` on the CLI, `limit` on the MCP `search_openlup_context` tool, and an optional `SearchContextOptions` argument on `searchContext(...)`.

### Discover and check the starter's owned settings

Update the installed OpenLup packages together. Include the target's
`owned/settings-host.ts` as a creation in the upgrade snapshot if that path
is absent. If the file exists, preserve it and merge the following additions by hand.

Ensure the upgraded application manifest declares `"zod": "4.6.6"` in
dependencies and update its lockfile. In `owned/settings-host.ts`, add the Zod
import after the `pg` type import, extend the settings type import, annotate
`entries`, and replace the existing filter as follows:

```diff
 import type { Pool } from 'pg';
+import { z } from 'zod';
-import type { SettingsAppBindings } from '@openlup/platform/operations/server';
+import type { SettingsAppBindings, SettingsFileEntry } from '@openlup/platform/operations/server';
-  const entries = {
+  const entries: Record<string, SettingsFileEntry> = {
-      entries: Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.value !== undefined)),
+      entries: Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.descriptor !== undefined || entry.value !== undefined)),
```

Copy the six `descriptor` members with their native Zod schemas from the target
starter's `file.entries` into the existing entries for
`offer.freeShippingFromMinor`, `offer.subscriptionDiscountBps`,
`purchase.reservationMinutes`, `subscriptionCreation.editWindowHours`,
`subscriptionOffers.deliveryCycles` and `subscriptions.lifecycleNoticeRetryBudget`.
Keep your value expressions, file locations and app-specific entries.
The filter keeps declarations with missing values and omits undefined
value-only reports.
If your binding has no `file` member yet, merge the target's
`file: { configuration, entries, validate }` section using your selected
configuration and existing startup assertion. Keep the installed policy
entries value-only and preserve your connected readers and stock source.

From the app root, pass these arguments to the settings script in `AGENTS.md`:

- `list --goal "free shipping"`
- `show offer.freeShippingFromMinor --json`
- `check --json`

Confirm that the list includes the key, show reports the expected file value and
check includes the six declarations. For a value reported without a descriptor,
add the matching descriptor as above and rerun. These reads require no database
connection.

### Discover and preview settings with the package command

- Use the settings script from the extracted application root as shown in its `AGENTS.md`.
  The settings script calls the installed experimental `openlup settings`
  command. `show` and `explain` work offline. To preview, pass the proposal with
  `--value <json>` or `--value -` for stdin.
- Upgrade the managed `package.json` and `ownership.json` to the target
  extraction. Include `owned/settings-host.ts` as a creation in the target
  snapshot only if that file is absent in the application. Keep an existing
  owned file and its local bindings. Append the **Change a business setting**
  section from the target's `AGENTS.md` to the application's guide when absent.
- If the upgrade refuses because the planned host path became occupied, keep the
  local file and remove its creation from the target snapshot. Replan and apply
  the reconciled snapshots, then replay. The installed application upgrades with
  its local host bindings intact.
- After applying the snapshot, update the installed dependencies to match the
  target extraction. Use the settings script with
  `show checkout_recovery_reminders --database-url <read-capable-url> --json`
  against the intended store to verify the command and the owned binding: this
  key is read through the reader that `owned/settings-host.ts` supplies. A
  missing or unloadable binding module returns `commerce_setting_read_unavailable`
  with exit 74. A module that loads without that reader returns the same code
  with exit 1 and the hint that no connected reader exists for this key. Stock or
  reminder policy installation remains a separate deployment step.

### Use the installed renewal horizon in the starter editor

Take the target extraction's `host/editor-ports.ts` through the managed upgrade
plan and apply. If local edits cause a conflict, move them to an application-owned
file outside both snapshots and restore the exact predecessor bytes in
`host/editor-ports.ts`. Replan and apply with the same snapshots. Keep the app
stopped until the managed snapshot and installed OpenLup versions match.

The running editor reads the installed horizon on its next stock read. This
upgrade needs no separate policy write or runtime privilege.

### Preview renewal stock protection before deploying

- The settings host supplies the stock source for the selected owned
  configuration. Pass `preview --help` to the settings script to see
  the connected syntax. Preview requires a read-capable PostgreSQL connection.

### Starter catalogue unit factor

- For a pristine starter, take the target extraction's `owned/catalogue.ts`.
  It declares one `openlup:piece` per `starter:each`.
- For a customized starter, add the exact factors from `owned/catalogue.json`
  to the corresponding count units in `owned/catalogue.ts`. For a unit that
  represents one piece, use `{ canonicalUnit: 'openlup:piece', unscaled: '1', scale: 0 }`.

No database step is required.

### Show database hints during starter installation

Take the target extraction's `lifecycle.mjs` through the managed upgrade plan
and apply. If local edits cause a conflict, move the local launch behavior to
an application-owned launcher outside both snapshots that delegates to
`lifecycle.mjs`. Restore the exact predecessor bytes in `lifecycle.mjs`, then
replan and apply with the same snapshots. Keep the app stopped until the
managed snapshot and installed OpenLup versions match.

When the schedule guard refuses installation, the starter prints the existing
message first and the retry hint on the next stderr line. Other installer
errors with a database hint use the same format. Installation retains the same
exit status and refusal codes. This file upgrade requires no additional
settings write or database grant.

### Starter paid receipts and account dates

A pristine upgrade replaces the managed `host/paid-mail.ts`,
`client/pages/account.ts` and `browser/acquisition.spec.ts` with the target
extraction's files. Paid receipts use the order currency's minor-unit exponent.
The account page shows the next cycle date in the market time zone.

If apply refuses because one of those files has local edits, move the edits to
application-owned files, keeping any imports they need. Restore the pristine
predecessor at each modified managed path, then apply again. Apply installs
the target managed files and replay preserves the application-owned files.

### Starter catalogue rules

Keep your existing `owned/catalogue.ts` validator when you upgrade. The
upgrade leaves the new rules bundle and test absent. To switch to installed
rules, copy `owned/catalogue-rules.cjs` and `owned/catalogue-rules.test.cjs`
from a fresh extraction of the target starter and move your content checks
to the bundle's `validateContent`. Run `node --test owned/catalogue-rules.test.cjs`,
then `./lifecycle up` to use those rules in the operator form.

- Clarify in the starter ownership guide which extraction modes commit the installation lockfile and which local address callback results the platform accepts.

### Starter installation test

Use the target extraction's managed `test/installation.test.ts` when the
predecessor file is pristine. The test checks one idempotent write per setting
with the configured value inside a single install transaction.

For a customized test, move independent local test cases and their imports to
an application-owned test file. Restore the pristine predecessor at the managed
path, then apply the upgrade. Apply and replay keep the local file and use the
exact target bytes for the managed test. Startup refusals retain their existing
behavior.

### Find more starter settings by goal

New neutral-store extractions declare payment retry timing, checkout limits,
shipping and tax, subscription care, the displayed returns period, price
rounding, and market settings in `owned/settings-host.ts`. Use the app's
settings script with `list --goal "payment retry"` or `list --goal "flat shipping"`
to find the owned file to edit, then run `check --json` for the selected
configuration.

An upgrade preserves an existing `owned/settings-host.ts`. To add these
settings to an existing app's search, copy the new declarations from the target
starter into your binding and keep your app's values, locations and custom
entries. This step is optional. Existing bindings and app behavior continue to
work without it. The upgrade requires no installed-policy step. If the settings
check refuses after reconciliation, correct the named declaration or startup
validation error and rerun it.

## [1.2.0]

- Publishable on the npm `latest` dist-tag as `1.2.0`, from tag
  `openlup-core-v1.2.0`.

### Changed

- Document the source starter's owned language registry, configured default and named startup copy refusals. The current platform language set remains `en` and `pl`.

Migration: Existing source-starter adopters add `market.defaultLocale` and compose the owned `market` registry from `owned/market.config.ts`. Keep `locales: ['en', 'pl']` and `defaultLocale: 'en'` for the previous demonstration behavior. This documentation change adds no npm API or SQL migration.

### Starter applications from 1.1.0

Migration: Before applying this set's managed starter files, reconcile the
owned files below against a separate target extraction. Keep immutable managed
snapshots from both extractions. Add `owned/market.config.ts` **only to the
target snapshot**, using that extraction's exact bytes; it is a new owned file,
not a newly managed customization. The upgrade CLI then creates it with the
usual conflict refusal, interruption recovery and replay behavior. Leave every
other owned path out of both snapshots. After creation, keep the market file
application-owned and outside future managed snapshots.

For each uncustomized file in this table, take the target extraction's bytes
before applying managed files. For customized files, preserve local values and
apply the reconciliation described below. Do not overwrite a customized file
with the demonstration defaults.

| Owned path | Reconciliation |
| --- | --- |
| `AGENTS.md` | Merge the target's task routes, representation bounds and explicit inventory-policy installation guidance into local contributor instructions. |
| `owned/renewal.config.ts` | Add account actions and pause choices; use the configured default locale for notices. |
| `owned/store.config.ts` | Add subscription creation, the installed inventory policy and the checkout recovery reminder schedule to every configuration. Compose the locale registry. |
| `owned/acquisition-policy.ts` | Optionally adopt the local address callbacks; the existing callback-free policy remains valid. |
| `owned/copy.ts` | Keep all required application copy keys for each configured locale. |
| `owned/editor-copy.ts` | Keep all editor keys for each configured locale. |
| `owned/quote-copy.ts` | Keep quote and refusal keys for each configured locale and the explicit refusal allowlist. |
| `owned/renewal-copy.ts` | Keep all renewal notice keys, including nested paid-order text, for each configured locale. |
| `owned/demo-seed.ts` | Read product name and description with `config.market.defaultLocale` instead of `.en`. |

`AGENTS.md` is extracted from the source template. Its guidance changes have no
startup refusal of their own; preserve local authority and contribution rules
when reconciling it with the target.

#### Account actions and pause choices

In `demoSubscriptionCare()` in `owned/renewal.config.ts`, add
`subscriptionCare.actions` with all five keys. The target defaults are:

```text
actions: {
  active: ['skip', 'slide', 'order_now', 'pause', 'cancel'],
  paused: ['resume', 'cancel'],
  cancelled: ['reactivate'],
  whilePaymentBlocked: ['pause', 'cancel'],
  whilePaymentExpired: ['cancel', 'resume'],
}
```

Each value is an array without duplicates, containing only `skip`, `slide`,
`order_now`, `pause`, `cancel`, `resume` or `reactivate`; empty arrays disable
actions. Missing keys, unknown keys or invalid arrays refuse startup with
`starter_subscription_actions_invalid`. State admission applies to all actions.
The payment-state allowlists apply to actions other than `reactivate`.
To disable reactivation, remove `reactivate` from `actions.cancelled`.
Native command guards still apply.

Add `subscriptionCare.pausePresets` with
`{ allowed: ['2_weeks', '1_month', 'indefinite'], default: '2_weeks' }`.
The equivalent target helper is `choice('2_weeks', '2_weeks', '1_month', 'indefinite')`
from `shared/policy.ts`. The allowed array must be nonempty, unique and limited
to those three values, and must contain the default. Missing or invalid choices
refuse with `starter_pause_presets_invalid`.

The target also adds `subscriptionCare.retention.pausePreset: '1_month'`.
This member is optional: omission uses `pausePresets.default`. If present, it
must be one of the allowed presets or startup refuses with
`starter_retention_configuration_invalid`. Preserve the existing retention
reason mapping, local timing and three-rung retry ladder.

#### Subscription creation and representation bounds

In every configuration in `owned/store.config.ts`, add
`subscriptionCreation: { editWindowHours: 72 }`, or retain a deliberate local
whole-hour value from 1 through 720. Missing, fractional or out-of-range values
refuse startup with `starter_subscription_creation_invalid`. This is the
initial subscription snapshot's edit window; it does not rewrite existing
subscriptions or replace the separate editing policy.

No owned edit is needed for the target's existing representation defaults.
Check customized offers: `offer.maxUnits` is at most 100, each per-SKU
subscription quantity domain has maximum 99, and
`maximumBaseLines + maximumAddonLines` is at most 50. Violations refuse startup
with `starter_units_above_representation` or
`starter_lines_above_representation`, respectively. The target keeps
`maximumBaseLines: 6`, `maximumAddonLines: 12` and per-SKU quantities 1 through
99; the total `maximumUnits: 1782` is a separate commercial bound.

#### Install the renewal stock policy explicitly

In every configuration in `owned/store.config.ts`, add
`inventory: { renewalProtection: { revision: 'starter-1', renewalProtectionDays: 14 } }`.
A customized policy has exactly `revision` and `renewalProtectionDays`: a
nonblank revision and an integer day count from 1 through 3660. Missing or
invalid policy refuses startup with
`inventory_renewal_protection_policy_invalid`.

Apply the selected platform package's complete native catalogue, including
`20261123130000_inventory_renewal_protection_policy.sql`, using the database
migration procedure in this guide. Then, with a dedicated
write-capable installation connection, explicitly call
`installRenewalStockProtectionPolicy(connection, config.inventory.renewalProtection)`
from `@openlup/platform/inventory` for the configuration being installed.
Read it back with `readRenewalStockProtectionPolicy(connection)` and confirm
both revision and day count before restarting. In the disposable demonstration,
the explicit `./lifecycle up` installation step calls this installer before
the HTTP host starts; application startup itself only reads the installed
policy. Never use the demonstration seed to migrate a customer database.

An absent key reads as `{ revision: 'default', renewalProtectionDays: 14 }`;
even though the days match, it differs from `starter-1`. Startup refuses
`starter_installed_policy_drift` whenever either installed field differs from
the owned policy. Editing a file or applying file snapshots installs no policy.
For later changes, deliberately install the selected revision and days again
with installation authority, verify the readback, then restart.

#### Install the checkout recovery reminder schedule explicitly

In every configuration in a customized `owned/store.config.ts`, preserve local
values and add `checkoutRecoveryReminders` with exactly `revision`,
`abandonedCart` and `checkoutRecovery`. The target uses the historical waves.

```text
checkoutRecoveryReminders: {
  revision: 'starter-1',
  abandonedCart: [
    { stage: 'first', afterHours: 1 },
    { stage: 'gentle', afterHours: 24 },
    { stage: 'last', afterHours: 72 },
  ],
  checkoutRecovery: [
    { stage: 'first', afterHours: 1 },
    { stage: 'last', afterHours: 20 },
  ],
}
```

Use a nonblank revision and a nonempty array for each reminder kind. Each wave
has exactly `stage` and `afterHours`. Use strictly increasing integer hours
from 1 through 2147483647, with unique stages and `last` as the final stage in
each array. `abandonedCart` allows `first`, `gentle` and `last`.
`checkoutRecovery` allows `first` and `last`. Startup and installation refuse
a missing or invalid schedule with `checkout_recovery_reminder_schedule_invalid`.

Apply the target platform package's complete native catalogue, including
`20261123140000_checkout_recovery_reminder_schedule.sql`. Then run the
explicit installation step for the selected configuration. On a dedicated
write-capable installation connection, call
`installCheckoutRecoveryReminderSchedule(connection, config.checkoutRecoveryReminders)`
from `@openlup/platform/commerce/server`. Use
`readCheckoutRecoveryReminderSchedule(connection)` to confirm the revision and
both wave arrays before restarting. In the disposable demonstration,
`./lifecycle up` runs the installer before starting the HTTP host.

Database-backed startup reads the installed schedule and refuses with
`starter_installed_policy_drift` if the revision, stages or hours differ from
the owned configuration. An absent setting uses revision `default`, which
differs from `starter-1` even when the waves match. The managed
`host/paid-mail.ts` selects the recovery subject by stage and retains the
hour-based rule for legacy payloads that have no stage.

#### Locale registry and copy

The new `owned/market.config.ts` exports `market` with
`locales: ['en', 'pl']` and `defaultLocale: 'en'`. After its target-only creation,
a customized application may choose a nonempty unique subset of `en` and `pl`;
the default must be in that subset. Empty or duplicate locales refuse startup
with `starter_locales_invalid`, unsupported languages with
`starter_locale_unsupported`, and a missing or unconfigured default with
`starter_default_locale_invalid`.
Omitting the new file prevents module loading with `ERR_MODULE_NOT_FOUND`.

Import the owned `market` registry into `owned/store.config.ts` and
spread it into every `market` object, preserving local country, currency and
timezone. The target `owned/renewal.config.ts` sets `notices.locale` to
`market.defaultLocale`. A pristine file takes that change; a customized notice
locale may stay when it is in `market.locales`, otherwise notices fall back to
`market.defaultLocale`. Startup refuses unsupported notice locales or country keys
other than two uppercase letters with `starter_renewal_configuration_invalid`.
A country mapping to a platform-supported locale outside `market.locales`
passes startup validation. Notice delivery falls back to `market.defaultLocale`.
For example, mapping a country to `pl` in an English-only registry delivers notices
in English. Keep mappings within `market.locales` by removing or remapping
entries for dropped locales.

Change the two product text reads in
`owned/demo-seed.ts` to `name[config.market.defaultLocale]` and
`description[config.market.defaultLocale]`.

Preserve customized translations in the four copy files above. The target uses
`LocaleCopy` from `shared/locales.ts`; copy, editor and quote key types come
from `shared/copy-keys.ts`, and `RenewalNoticeText` comes from
`shared/renewal-config.ts`. Adopt those typed forms when adapting registries;
keep `CopyKey` exported from `owned/copy.ts` and use `quoteRefusalKeys` for
`isQuoteRefusalCode`, as in the target, so the refusal allowlist is independent
of a translation. Every configured locale must have nonblank strings for the
complete key inventory, including `renewalNoticeCopy`'s `paid` members. Extra
inactive translations may remain. The managed locale test checks coverage and
startup validation and accepts customized wording.

The same requirement applies to localized brand, store, media, product,
recovery message, return/hold choice and acquisition-address labels in owned
data, including `owned/catalogue.ts`, `owned/subscription-editing.ts` and
`owned/acquisition-addresses.ts`, even though those files need no default edit.
Missing or blank text refuses with `starter_locale_copy_missing`, naming its
path and locale. Malformed recovery state/message inventories still refuse
with `starter_recovery_configuration_invalid`.

#### Optional local address callbacks

The target's `savedAddressValidation()` in `owned/acquisition-policy.ts` adds
`local.normalizePostalCode`, `local.isValidPostalCode` and `local.normalizePhone`.
Its fictional defaults remove postal whitespace, accept two uppercase letters
and four digits, and normalize eight local phone digits to `+999` (also
accepting that prefixed form after removing whitespace, parentheses, plus and
hyphens). A customized policy may omit `local` to keep the existing fallback;
there is no new required owned member. If provided, all three callbacks must
be functions or construction refuses with `saved_address_policy_invalid`.
Use the application's own country formats. These callbacks run only when the
selected country resolves to the policy's configured country, including aliases.
Normalization can run more than once per parse. Keep the callbacks deterministic
and effect-free, without I/O, authorization checks or reads of mutable state.
The platform trims and collapses input whitespace and uppercases postal input
before normalization. Postal input and output are bounded to 24 characters and
phone input and local output to 64. Postal normalization must return a
nonempty string and `isValidPostalCode` must return literal `true` to accept;
any other result refuses the field. Return `null` to refuse a supplied phone.
A callback throw refuses the affected field with its configured policy message.

#### Managed tests that pin demonstration values

`test/e4-oms.test.ts` expects the demonstration postal and phone formats.
`test/renewal.test.ts` expects the demonstration account action lists, allowed
pause presets and both pause defaults. `test/address-outcomes.test.ts` matches
the demonstration wording for a change that applies from the next parcel.
`test/acquisition-quote.test.ts` requires the translations of three price
refusal codes to exceed 20 characters, although startup accepts any nonblank
translation. `browser/acquisition.spec.ts` ages a checkout by 21 hours and
expects two recovery reminder emails; a customized reminder schedule needs its
timing fixture and expected reminder count adapted.
`browser/acquisition.spec.ts` also uses the demonstration saved-address formats,
account actions and pause defaults. The browser specs (`browser/*.spec.ts`,
including `editor-components.spec.ts`, `e4.spec.ts`, `journey.spec.ts` and
`subscription-journeys.spec.ts`) locate controls by their demonstration labels,
such as "Back to account"; rewording owned copy requires updating those
locators. After extraction, these are application tests. If you keep the callback-free policy, narrow action lists, omit
`retention.pausePreset` or rewrite copy, adapt or replace the affected fixtures
and assertions in your application. Startup validation defines the configuration
contract.

`test/installation.test.ts` checks that installation writes the schedule from
the owned configuration and accepts valid customized waves.
`test/checkout-recovery-stage.test.ts` checks subject selection for explicit
stages and the historical hour rule for legacy payloads.

After reconciliation, apply the managed snapshots, install the target's exact
dependencies and run typechecking, build, application tests and startup checks.
Keep customized owned bytes outside the managed snapshots. Npm-only
applications have no starter-owned file migration.

## [1.1.0]

- Publishable on the npm `latest` dist-tag as `1.1.0`, from tag
  `openlup-core-v1.1.0`.

- docs: document the required owned-file migration from the 0.43.0 starter,
  using target-only snapshot entries and the existing installed upgrade CLI.
  The published 1.0.0 set did not pass exact-set qualification for starter
  upgrades and is superseded by 1.1.0; 1.1.0 qualification is recorded after
  publication. This migration guide changes no runtime or SQL.

Migration: Starter applications from 0.43.0 must add `owned/quote-shipping.ts`,
`owned/renewal-policy.ts` and `owned/catalogue.json` only to the target snapshot,
and migrate the contracts in `owned/store.config.ts`, `owned/quote-copy.ts`,
`owned/subscription-editing.ts` and `owned/catalogue.ts` before applying managed
files. Use the target extraction's bytes for pristine files; preserve local
values when adapting customized files. Follow the starter section in the
1.0.0 upgrade guide shipped with this set. Npm-only applications require no
owned-file migration. Starters targeting 1.1.0 also migrate
`owned/renewal.config.ts` with the required `subscriptionCare.retention`
mapping/default and the existing three-rung retry budget, as described in the
1.1.0 upgrade guide; this also applies when upgrading a 1.0.0 starter.

Align the current source starter and reader guidance with `MAX_CADENCE_DAYS`
(1..3660 whole days), removing the former starter database refusal above 90.
Applications continue to choose their offered cadences.

Migration: apply the matching platform package's complete native catalogue,
including `20261122190000_subscription_cadence_bound.sql`, before using longer
cadences. This change is unreleased. Checkout-command and saga-fallback replay
of stored cadence above 3660 can still quote before replay; that unreleased
development-data case remains a follow-up.

## [1.0.0]

- Preserve the experimental registry readiness code annotation in emitted declarations;
  the seven established readiness codes retain their stable contracts.

- Publishable on the npm `latest` dist-tag as `1.0.0`, from tag
  `openlup-core-v1.0.0`.
- Accept stable MAJOR.MINOR.PATCH package versions in readiness declarations;
  continue to refuse leading zeros and prerelease suffixes.

Label declaration occurrences as unverified public-import leads. Resolve the
selected application's reachable declared OpenLup packages and required Core
through Node's npm node_modules lookup, including workspace hoisting and linked
packages. Check selected versions against the owning npm lockfile and retain
application-only source scans. MCP reads accept only the selected package's
exact returned path and retain bounded ordinary-file and realpath checks.
Refuse Node package self-references instead of labelling checkout source as an
installed dependency.

Migration: no result fields or package exports change. Declaration hits do not
prove public imports; use the installed exports and examples. For hoisted npm
installs, use the installed-manifest executable recipe in the lookup README.

Add browser-safe exact catalogue quantities, canonical units, comparison and declared-unit conversion using decimal strings and BigInt. Inexact canonical values refuse without rounding.

Migration: additive exports on the existing catalog entry. Existing identifier schemas are unchanged. No database, subscription or capability change; target package set 0.44.0.

Add `cataloguePositionNetFromGross` and `allocateCatalogueDiscountedGrossTotals`
to the existing pricing subpath. They preserve the existing position arithmetic:
integer included-VAT net rounding and discount allocation by largest remainder,
with equal remainders resolved by input position.

Migration: These exports are additive and unbound. Existing quote arithmetic,
subscription agreements and independent invoice verification stay unchanged.
Callers explicitly compose the helpers with already validated position money
in one selected currency and preserve the original position order. The net
helper retains native integer-conversion errors; the allocator retains its
existing refusal messages. No data migration or activation is supplied.

- Mark unbound catalogue quantity, money and registry-observation symbols
  `@experimental`; retain the existing consumed quantity contract without the tag.

Migration: no runtime, signature or import change. The added TSDoc tags identify
experimental symbols for compatibility guidance.

Add opt-in catalogue definition/quantity/v1-draft checks, explicit refusal
fixtures and installed recipes with a copied stationery skeleton. Attribute/projection and combination fixtures reuse their owners; taxonomy, tax,
profile and promotion semantics remain explicitly pending.

Migration: Additive tooling for the next package set. Old imports and v1 canonical
bytes remain unchanged. The new Node-only `@openlup/platform/catalog/testing`
subpath and `openlup catalogue check --packs ./owned/catalogue.json --json` require
explicit JSON fixture text; the supplied file is never imported. No database migration, installation,
host wiring, publication or capability activation occurs. Upgrade all packages as
one exact set; an offline PASS is scoped evidence only.

Integrate attribute validation/projection and V2 combination owners into the
offline catalogue checker. Replace executable subjects with JSON text and the
copied executable skeleton with one static JSON fixture. Reference and refusal
observations are checked without invoking caller code; retained identities are
derived from fixture options and prove no persisted bytes or history.

Migration: For the unreleased 0.44.0 set, migrate module-based callers to
`await runCatalogExtensionConformance(JSON.stringify(subjectData))` and CLI files
to `openlup catalogue check --packs ./owned/catalogue.json --json`. Omit
`validateContent`; requested application content validation is unavailable (2).
Replace refusal callbacks with `observedCode` and `zeroEffects` records, reference
ports with resolution rows, and retained identity bytes with options. The single
entry retains report fields, deterministic ordering and the five CLI exits.
No SQL, publication, subscription changes or capability activation occurs.

Add optional inert catalogue registry observations to readiness, including the
`registry_missing_referenced_version` refusal for referenced type versions missing
from code or carrying a different digest.

Migration: additive `ReadinessInput.catalogRegistry` and `CatalogRegistryObservation`
exports on the existing readiness entry. Existing inputs keep their behaviour.
`complete: false` or a NULL installed definition digest yields existing `unknown`
readiness rather than treating hidden references as ready. The application owns observation and database identity; no boot hook, installer,
provider call or runtime activation is added. Target package set 0.44.0.

Document the unbound attribute owner beside the offline catalogue checker and
include its shared issue codes in the generated installed refusal-to-recipe links.
The recipe links include the per-slot UTF-8 text-index refusal
`attribute_projection_text_too_large`.
The checker retains its existing definitions, exact quantity and v1 draft scope;
attribute-value/projection integration remains pending.

Migration: documentation additions only. Existing APIs, strict v1 drafts and
checker exit/refusal behavior are unchanged. Owner availability and recipe links
grant no publication, serving or capability activation authority.

Declare per-subpath stable, experimental and test-support policies for the coherent 1.0.0 package set. Stable APIs follow SemVer with open unions and literal sets; symbols tagged `@experimental` remain outside the stable promise. Consumer evidence is explicitly first-party.

Migration: keep a default branch for unknown union and literal-set values. Check the generated maturity table for experimental and test-support subpaths before upgrading. No runtime behavior or package export changes.
- Allow intentional API snapshot updates with a new or modified package change fragment; retain changed `CHANGELOG.md` as a legacy route. Fragment contents are validated during release preparation.

Export `MAX_CADENCE_DAYS = 3660` from the existing browser-shareable
`@openlup/core/subscription` contract for fresh platform cadence admission.
The ten-year whole-day limit avoids the timestamp and settlement integer
overflows admitted by the former PostgreSQL integer maximum, with lateness margin.
Applications continue to own offered cadences.

Migration: fresh quotes, drafts and editor results above 3660 days now refuse.
Historical transport, stored data and completed receipts keep their integer
representation. Completed editor, native draft and renewal receipts replay before
current limits; replay above 3660 is not guaranteed on checkout-command or
saga-fallback paths that quote before replay. No released data can contain such
values: no published version admitted cadence above 120, and PR4a's widening is
unreleased. Existing SQL and starter guards still refuse above 90 pending a
separate migration.

## [0.43.0]

- Publishable on the npm `latest` dist-tag as `0.43.0`, from tag
  `openlup-core-v0.43.0`.

- Keep the shared fulfillment status facade and generated JSON neutral; provider dictionaries own translation. Canonical `packed` remains preferred and every historical display alias keeps its customer-step result.

Migration: shared status-map JSON no longer carries adapter trace columns. Consumers needing provider translation use adapter-owned dictionaries. Existing status tokens, ranks, effects and customer steps are unchanged.
## [0.42.0]

- Publishable on the npm `latest` dist-tag as `0.42.0`, from tag
  `openlup-core-v0.42.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.42.0`
  package set. The reader guide adds the native payments upgrade notes.
## [0.41.0]

- Publishable on the npm `latest` dist-tag as `0.41.0`, from tag
  `openlup-core-v0.41.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.41.0`
  package set. The reader guide lists Platform's new `./payments/testing` subpath.
## [0.40.0]

- Publishable on the npm `latest` dist-tag as `0.40.0`, from tag
  `openlup-core-v0.40.0`.

- @openlup/core size growth: The reader guide now ships under `docs/guide/` and is measured by its own `pack.guide` cap; the code and root documentation classes are unchanged.

- Register the platform-owned ecommerce-export and checkout-qualification event vocabulary. This adds no executor or handler and activates no provider; the host selects disjoint claim allowlists explicitly.

- Ship the reader guide under `docs/guide/`; start with `docs/guide/README.md`.
- Search the installed reader guide, package `AGENTS.md`, `README.md`, declarations and exports with `openlup-context` and its MCP tools. Upgrade questions also search `CHANGELOG.md`.
- Stop shipping the package-root `AGENT_CONTEXT.md` corpus. Result and JSON output shapes are unchanged; a hit's optional `owner` field is no longer set.
## [0.39.0]

- Publishable on the npm `latest` dist-tag as `0.39.0`, from tag
  `openlup-core-v0.39.0`.

- Republish unchanged Core runtime, exports and SQL with the complete `0.39.0`
  package set.
## [0.38.0]

- Publishable on the npm `latest` dist-tag as `0.38.0`, from tag
  `openlup-core-v0.38.0`.

Report bounded declaration and opt-in source scan coverage in `openlup-context` JSON, and show a notice when a scan reaches its file budget.

Migration: JSON consumers may receive an additive top-level `scans` array. Its conservative `limitReached` indicates the budget was reached, not that another eligible file exists; filters and other bounds still apply.

- Add opt-in `openlup-context mcp` stdio lookup for installed OpenLup context, with offline search and bounded installed-file reads. No kernel export or runtime dependency changes.

- Declare npm `keywords`, a `homepage` pointing at the package README in the
  source repository, and the issue tracker as `bugs`, so registry search and
  package pages lead to the documentation and to issue reports.

- Export `./package.json`, so tooling and agents can read the installed
  version and metadata with `import.meta.resolve("@openlup/core/package.json")` or
  a JSON import. It adds no code entry point.
## [0.37.0]

- Publishable on the npm `latest` dist-tag as `0.37.0`, from tag
  `openlup-core-v0.37.0`.

- Ship declaration maps that navigate to the packaged TypeScript sources,
  consumer-first installation guidance and release-tagged agent source citations.
- Allow Node `>=24` while
  retaining Node 24 for contributor verification. Pin exact package versions and
  upgrade the OpenLup set together.
- The tool-only installed context lookup accepts release citations only for its
  own package and installed version, and deduplicates shared canonical owners
  across the matching package set without fetching links.

- Recognize `commerce.settlement.settled`, already emitted by the platform settlement rail, in `PLATFORM_EVENT_VOCABULARY`. A known settlement fact without a registered consumer can remain pending without blocking a later paid receipt on the same order aggregate. This adds no handler, acknowledgement, delivery or SQL seed.

Migration:

Hosts using the complete vocabulary for readiness must supply an explicit owned `ignored` or `dormant` exemption for this type when they select no consumer. The claim allowlist still derives from handlers; readiness refusal for an unhandled, unexempted type is unchanged. No schema, grant or package-version change is needed in this source fix.
## [0.36.0]

- Publishable on the npm `latest` dist-tag as `0.36.0`, from tag
  `openlup-core-v0.36.0`.
## [0.35.0]

- Publishable on the npm `latest` dist-tag as `0.35.0`, from tag
  `openlup-core-v0.35.0`.
## [0.34.0]

- Publishable on the npm `latest` dist-tag as `0.34.0`, from tag
  `openlup-core-v0.34.0`.

- Republish with the complete `0.34.0` package set for Platform’s optional
  measurement consent policies. Core runtime, exports and SQL are unchanged.
## [0.33.0]

- Publishable on the npm `latest` dist-tag as `0.33.0`, from tag
  `openlup-core-v0.33.0`.

- Improve installed context results by separating nested Markdown sections,
  suppressing copied excerpts when their installed owner page is also found,
  and adding opt-in `--package-code` source search. The small generated context
  now includes migration, idempotency, provider-adapter and
  subscription/delivery owner routes.
## [0.32.0]

- Publishable on the npm `latest` dist-tag as `0.32.0`, from tag
  `openlup-core-v0.32.0`.

- Clarify that the payment retry-count helper enforces only its local numeric
  bound and does not establish retry permission or compliance; runtime behavior
  is unchanged.
- Add the Node-only `openlup-context` bin for offline lookup across installed
  package documentation. It returns source citations, supports JSON results and
  an optional bounded local code scan, and adds no runtime dependency. A root
  `AGENT_CONTEXT.md` packages excerpts of canonical guidance with source paths,
  line ranges and excerpt digests; check cited source before relying on them.
## [0.31.0]

- Publishable on the npm `latest` dist-tag as `0.31.0`, from tag
  `openlup-core-v0.31.0`.

## [0.30.0]

- Publishable on the npm `latest` dist-tag as `0.30.0`, from tag
  `openlup-core-v0.30.0`.

## [0.29.0]

- Publishable on the npm `latest` dist-tag as `0.29.0`, from tag
  `openlup-core-v0.29.0`.
## [0.28.0]

- Publishable on the npm `latest` dist-tag as `0.28.0`, from tag
  `openlup-core-v0.28.0`.

## [0.27.0]

- Publishable on the npm `latest` dist-tag as `0.27.0`, from tag
  `openlup-core-v0.27.0`.
## [0.26.0]

- Publishable on the npm `latest` dist-tag as `0.26.0`, from tag
  `openlup-core-v0.26.0`.
## [0.25.0]

- Publishable on the npm `latest` dist-tag as `0.25.0`, from tag
  `openlup-core-v0.25.0`.

- Keep active subscriptions unchanged when the retry ladder is exhausted; the compatibility function emits no pause event and retains historical paused-row recovery.

Migration notes: Exhaustion no longer changes an active subscription to paused. Existing paused records are not rewritten; explicit customer lifecycle commands and historical recovery remain separate.
## [0.24.0]

- Publishable on the npm `latest` dist-tag as `0.24.0`, from tag
  `openlup-core-v0.24.0`.

- Require Zod `^4.6.6` to fix GHSA-mrhx-c7xc-m3w5; oversized constrained
  collections fail before element validation accumulates errors. Public exports
  and accepted bounded inputs are unchanged.

- Republish the remaining APIs, runtime behavior and shipped SQL unchanged from `0.23.0`.

Migration: upgrade the complete set together for exact internal peers; core introduces no API or schema migration. The Zod floor above changes validation of oversized constrained collections.

### Known limitations

The fulfillment status map retains localized adopter labels; hosts still need injected labels or internationalization keys.
## [0.23.0]

- Publishable on the npm `latest` dist-tag as `0.23.0`, from tag
  `openlup-core-v0.23.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.22.0` as part of the complete `0.23.0` package set.

Migration: upgrade the complete set together for exact internal peers; core introduces no API or schema migration.

### Known limitations

The fulfillment status map retains localized adopter labels; hosts still need injected labels or internationalization keys.
## [0.22.0]

- Publishable on the npm `latest` dist-tag as `0.22.0`, from tag
  `openlup-core-v0.22.0`.

- Add pure fulfillment status, tracking-progress, current-parcel and canonical
  fact-parser helpers to the existing `./fulfillment` subpath. Generic fact types
  retain their names; narrowed fact aliases use the `Canonical` prefix. New
  fulfillment re-exports carry the same `@beta` annotation as existing facts.

Migration: existing platform fulfillment imports remain compatible re-exports;
no application import or schema migration is required.

### Known limitations

- `FULFILLMENT_STATUS_MAP` carries localized adopter labels. Replace them with host-injected labels or internationalization keys before any stable-framework claim.
## [0.21.0]

- Publishable on the npm `latest` dist-tag as `0.21.0`, from tag
  `openlup-core-v0.21.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.20.0` as part of the complete `0.21.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.

## [0.20.0]

- Publishable on the npm `latest` dist-tag as `0.20.0`, from tag
  `openlup-core-v0.20.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.19.0` as part of the complete `0.20.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.
## [0.19.0]

- Publishable on the npm `latest` dist-tag as `0.19.0`, from tag
  `openlup-core-v0.19.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.18.0` as part of the complete `0.19.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema migration in this release.

## [0.18.0]

- Publishable on the npm `latest` dist-tag as `0.18.0`, from tag
  `openlup-core-v0.18.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL from `0.17.0` as
  part of the complete `0.18.0` package set.

Migration: upgrade the complete set together; core introduces no API or schema
migration in this release.

## [0.17.0]

- Publishable on the npm `latest` dist-tag as `0.17.0`, from tag
  `openlup-core-v0.17.0`.

- Republish unchanged APIs, runtime behavior and shipped SQL as part of the
  complete `0.17.0` package set.

Baseline evidence (2026-10-20): published `0.16.0` tarball 161,232 packed bytes,
SHA256 `48abf4ea8ddc446b8d6e2c610801e2cfcbe5575743bd5a61fbb8b8b50a2b36a3`.
The initial `0.16.0` release-gates baseline is retained under S1 option B.

## [0.16.0]

- Publishable on the npm `latest` dist-tag as `0.16.0`, from tag
  `openlup-core-v0.16.0`.

- Add optional logical module selection, dependency/entry contracts, module-qualified bindings and module diagnostics to experimental `./readiness`. Each selected module retains an independent schema requirement within one artifact.

Migration: additive API; existing manifests and loaded packages that omit module fields keep byte-identical readiness reports and binding keys. To opt an artifact in, observe `LoadedPackage.modules` and supply exactly one manifest `module` per selected id, with its logical kind, provided entries and in-artifact dependencies. Bind ports, triggers and routes as `package/module:id`; keep artifact kind/version and environment keys unchanged. Mixed modes, missing dependencies/entries and duplicate module/event/schedule/route ownership refuse using existing codes. Empty selections need no contributions; disabled modules need no bindings or schema probe. Inspect optional issue `module` when diagnosing module/schema failures. No release, publication or activation is performed by this change.

## [0.15.0]

- Publishable on the npm `latest` dist-tag as `0.15.0`, from tag
  `openlup-core-v0.15.0`.

- Republished unchanged.

## [0.14.0]

- Publishable on the npm `latest` dist-tag as `0.14.0`, from tag
  `openlup-core-v0.14.0`.

- Add experimental `buildGroupedPostgresSchemaProbe`, `decodeGroupedPostgresSchemaRows` and `PostgresSchemaCatalogEntry` on `./readiness` for one ordered, parameterized PostgreSQL catalog read with table, column and exact function-overload shapes. The strict decoder refuses incomplete or malformed rows without exposing catalog bodies.

Migration: additive API; existing scalar probes, observations, readiness codes and deadlines remain unchanged. Catalog rows use jsonb text, definition-string/null aggregates and raw pg_policy values; the decoder accepts text only. Hosts retain connection, snapshot, identity, digest and admission ownership. This preparation targets the 0.14.0 MINOR set; merging it does not publish packages.

## [0.13.1]

- Publishable on the npm `latest` dist-tag as `0.13.1`, from tag
  `openlup-core-v0.13.1`.

- Republish the unchanged core API and implementation with the repaired outbox publication as the complete `0.13.1` package set.

## [0.13.0]

- Publishable on the npm `latest` dist-tag as `0.13.0`, from tag
  `openlup-core-v0.13.0`.

- Add experimental outbox envelope/handler descriptors, structural validation, job lease and candidate readiness contracts.
- Check package inventory, event ownership/coverage, actual bindings and qualified schema observations before admitting a new candidate.

Migration: existing exports remain; compose the selected rail and bind its schema probe before activation. Unknown observations refuse the new candidate and do not stop a serving version.


### Changed

- `AGENTS.md` gains a required "Using this package in an application" section: do not edit or
  patch the installed package, change behaviour through its seams, and upgrade every
  `@openlup/*` package together. `docs:check` refuses a guide without it.

## [0.12.0]

### Removed

- **API REMOVAL: the `./checkout` subpath.** It held only an
  `Idempotency-Key` header-shape helper that no checkout path used.

  Migration: replace

  ```ts
  import { validateCheckoutIdempotencyHeader } from "@openlup/core/checkout";
  ```

  with an application-owned validator, or delete the call if, like the
  reference checkout, your checkout carries its idempotency key in the
  request body.

### Changed

- **BEHAVIOUR CHANGE for the subscription status matrix.** `cancelled` is no
  longer terminal: `cancelled -> active` is now an allowed edge. This is the
  owner win-back that the managed SQL guard
  `public.subscription_guard_status_transition` already admits. Only the new
  `reactivateSubscription` takes that edge. `resumeSubscription` still leaves
  `paused` only and still refuses a cancelled subscription. `completed` stays
  terminal. A caller that treated `cancelled` as final must now expect a
  reactivated subscription to renew again.
- **BEHAVIOUR CHANGE: an exhausted retry ladder now has a modelled outcome.** A
  renewal whose refusals ran past the last rung may pause an active
  subscription through `pauseSubscriptionForExpiredDunning`, which is the
  sanctioned non-payment rule. It is the only engine path that suspends a live
  subscription for a reason the owner did not choose. A ladder cut short by a
  terminating refusal class, or a failure that still has a retry after it, is
  refused as `dunning_not_exhausted` and leaves the subscription active.
  `recordPaymentFailure` is unchanged and still never touches the subscription.
- `SubscriptionEngineErrorCode` gains `missing_payment_method` and
  `dunning_not_exhausted`. An exhaustive `switch` over the union must handle
  both.

- `release-gates.json` sets `packageRelease.versionRule` to `0.N.P`. Below
  1.0 every `@openlup/*` package carries one set version: a minor set for any
  API, behaviour or schema change, a patch set for a fix only.

  Migration: a tool that reads `versionRule` expects the set rule. Before:
  `"versionRule": "0.<n>.0"`. After: `"versionRule": "0.N.P"`.

- Publishable on the npm `latest` dist-tag as `0.12.0`, from tag
  `openlup-core-v0.12.0`.
- Publishable on the npm `preview` dist-tag as `0.11.0`, for source preview
  `openlup-source-preview/11`.
- Publishable on the npm `preview` dist-tag as `0.10.0`, for source preview
  `openlup-source-preview/10`.
- Publishable on the npm `preview` dist-tag as `0.9.0`, for source preview
  `openlup-source-preview/9`.
- Publishable on the npm `preview` dist-tag as `0.7.0`, for source preview
  `openlup-source-preview/7`.
- Publishable on the npm `preview` dist-tag as `0.6.0`, for source preview
  `openlup-source-preview/6`. Directory `npm publish` stays refused.

- **BREAKING for `slugSchema`'s accepted language.** The `./catalog` schema no
  longer trims its input, so a slug with leading or trailing whitespace is now
  rejected rather than normalised and accepted, which is what the published
  `catalogSlugFormat` it tests against always described. A caller that relied on
  that normalisation must trim before validating.
- **BREAKING for the retry ladder's semantics.** `nextRetryAttemptAt` now
  TERMINATES past the end of the ladder instead of capping at its last slot: an
  attempt beyond the configured backoff length answers `null`, which is the pause
  signal, rather than repeating the final interval forever. The stored schedule
  this kernel mirrors has always terminated, so the two rails now agree; the
  previous capping behaviour meant a caller asking for attempt 4 (or 9) was told
  a fourth charge was scheduled when none was. Callers that guarded with
  `attempt <= maxRetryAttempts()` before calling should drop the guard — asking
  for the next slot IS the decision, and a second copy of the budget check is how
  the two rails drifted apart in the first place.

### Added

- `AGENTS.md` ships in the tarball. It states the package's kind and each
  subpath's maturity, gives one wiring example that compiles in CI, points to
  the shipped sources and declarations, and lists the readiness codes the
  package raises (none yet).
- `release-gates.json` schema 5 declares the package kind (`"kind": "kernel"`)
  and splits the pack budget. Code files (dist JavaScript, declarations and
  shipped sources) and root documentation and metadata files each have their
  own caps on packed bytes and files; the tarball total stays as a backstop.

  Migration: a tool that reads `release-gates.json` checks `schemaVersion: 5`.
  Before: `"pack": { "maxPackedBytes": …, "maxFiles": … }`. After: `"pack": {
  "code": { "maxPackedBytes": …, "maxFiles": … }, "docs": { … },
  "maxPackedBytes": …, "maxFiles": … }`.
- Add neutral checkout recovery evidence, method, operation and action contracts
  to the existing payment surface. They describe guidance only and do not change
  payment admission, renewal classification or enabled payment methods.
- Export neutral lookup normalization from `./company-identity` for extensions.

- `SUBSCRIPTION_STATUS_TRANSITIONS`, the frozen status matrix, and
  `canTransitionSubscriptionStatus` on `./subscription`. The matrix mirrors the
  managed SQL guard over the engine's four statuses, and a contract test
  enumerates every ordered pair.
- `reactivateSubscription`, the win-back from `cancelled`. It needs a stored
  payment method and restarts the schedule `RESTART_LEAD_DAYS` (two) days out,
  never earlier than the stored `nextCycleAt`.
- `isDunningLadderExhausted(cycle, cadence?)` on the retry ladder. It holds when
  a cycle is `payment_failed`, has nothing scheduled, and its attempt is past
  `maxRetryAttempts(cadence)`.
- `pauseSubscriptionForExpiredDunning` and
  `resumeSubscriptionFromExpiredDunning`. The resume is the customer's recovery
  from the non-payment pause: it takes an optional replacement method, skips the
  uncollected cycle, and restarts the schedule like a win-back.
- `recordPaymentFailure` takes an optional `cadence`, so a deployment ladder
  reaches the schedule and the exhaustion check alike. Callers that pass none
  keep the shipped ladder.
- `recordPaymentFailure` accepts an optional neutral `failureClass` and passes it
  to the canonical retry-ladder decision. Existing callers remain
  source-compatible. The shipped terminating-class set is exactly
  `["hard_do_not_retry"]`: that refusal gets no later rung, while every other
  class keeps the existing 24h/72h/168h schedule.
- Class-aware retry termination on `./subscription`.
  `CycleRetryCadence` gains an optional `terminatingFailureClasses`, the new
  `ladderTerminatedByClass(failureClass, cadence?)` answers whether the REASON
  for a refusal ends the ladder, and `nextRetryAttemptAt` / `shouldScheduleRetry`
  take an optional trailing `failureClass`. `DEFAULT_CYCLE_RETRY_CADENCE` ships
  only `hard_do_not_retry`. The predicate fails open for an absent or unlisted
  class, for a listed class the taxonomy does not recognise, and for a listed
  class that `failureClassDecision` still permits. Only explicit membership plus
  the taxonomy's existing refusal can end the ladder early.
- Injectable retry cadence on `./subscription`: `CycleRetryCadence` and the
  frozen `DEFAULT_CYCLE_RETRY_CADENCE` (24h/72h/168h). `nextRetryAttemptAt`,
  `shouldScheduleRetry` and `maxRetryAttempts` each take an optional cadence and
  default to the shipped one, so a deployment can publish its own ladder without
  forking the kernel and nothing changes for a caller that passes none.

- Pack budgets raised (packed 98 KiB -> 106 KiB, unpacked 448 KiB -> 480 KiB;
  file count unchanged at 186): the new allocation kernel ships as one source file
  plus its two build artifacts, and its adopter-facing JSDoc — the floor-clamp
  rule, the two-line split rationale and the failure-versus-throw split — is most
  of the added bytes. The docs are the deliverable, so the budget moves rather
  than the docs. Measured, not estimated: clean base packs 98532/446519/183 and
  this change packs 106488/475826/186.
- Experimental bundle target-price allocation on `./pricing`:
  `allocateBundleTargetPrice`, the pure kernel that turns ONE operator-set price
  for a composed bundle into exact per-component money. Largest-remainder
  (Hamilton) split weighted by each component's own reference subtotal, all in
  BigInt, ties broken by component code so output never depends on input order.
  Two rules bound it — a component never allocates below its minimum payable per
  unit (and a component priced under that minimum is held to its own reference
  price, because no floor may lift a component above what it is worth), and never
  above its reference unit price. A quantity whose allocated subtotal does not
  divide evenly emits TWO lines rather than a rounded unit price, so the
  `unitPrice x quantity === lineSubtotal` identity every quote line refines still
  holds. The single asserted invariant is that the emitted lines sum to the target
  exactly. Three refusals stay data rather than exceptions: nothing to weigh
  against, a target above the sum of the parts, and a target that cannot cover
  every minimum payable. No clock, no randomness, no I/O.
- Line-scoped `bundle` component in the pricing breakdown vocabulary, with an
  optional `bundle_allocated_discount_minor` on the line input: positive on the
  way in, emitted as one negative component, absent or zero emits nothing. It is
  line-scoped rather than order-scoped because a bundle prices a subset of the
  cart, and refunding one line must return exactly what that line was charged.
- Pack budgets raised (packed 90 KiB -> 94 KiB, unpacked 416 KiB -> 432 KiB,
  files 180 -> 186): one new kernel module ships as a source file plus its build
  artifacts and their maps, and its adopter-facing JSDoc is most of the added
  bytes. The docs are the deliverable, so the budget moves rather than the docs.
- Experimental payment-method lifecycle vocabulary on `./payment`: the five
  transitions a rail may report about a method it holds on file
  (`method_registered`, `method_updated`, `method_revoked`, `method_expired`,
  `method_suspended`), the neutral event an adapter translates its own event
  names into, and the three published facts (`schemeLabel`, `lastDigits`,
  `expiresAt`) a transition may carry — never the instrument number. Plus two
  pure helpers: `endsStoredMethodUsability`, the single place that answers
  whether a transition means the method can no longer back a charge (a rotation
  is not a death), and `expiryInstantFromMonthYear`, which pins the convention
  that a month-and-year validity runs to the LAST instant of that month in UTC.
  No rail is named and no clock, network or storage is read.
- Pack budgets raised (packed 88 KiB -> 90 KiB, unpacked 400 KiB -> 416 KiB): the provider-capability contracts
  add ~0.9 KiB of shipped declarations and their adopter-facing JSDoc; the
  docs are the deliverable, so the budget moves rather than the docs.
- (formatting) the block-reason alias is declared single-line so the
  generated declaration snapshot carries no trailing whitespace.
- Experimental payment-provider capability contracts on `./payment`: a
  descriptor an adapter publishes so renewal and dunning can decide from
  CAPABILITIES — whether stored consent evidence must be read and whether it
  is chargeable unattended, which provider flow an unattended charge uses,
  what payer context the request needs, and what a stored method must satisfy
  before a charge — plus a registry contract keyed by provider kind. Types
  only, with no provider named and no runtime consumer yet; branching on
  provider identity is unchanged.
- Experimental payment-failure taxonomy on `./payment`: a pure classifier that
  resolves a refusal into one of seven neutral classes from optional evidence
  (scheme retry advice, adopter-asserted neutral hints, an opaque decline code
  read through an adopter-supplied hint table, and the internal reason key),
  with a documented precedence order, a frozen per-class retry decision record,
  and a scheme retry ceiling helper pinned at 15 attempts per 30 days. The
  kernel embeds no acquirer code tables and has no runtime consumer yet; retry
  scheduling is unchanged.
- Experimental provider-neutral payment-decline evidence on `./payment`, with
  a provider code (never free-form prose) and retryability hint that lets
  adopters classify synchronous PSP refusals without persisting customer data.
  Extended with optional `declineCode` and `adviceCode`, so a refusal keeps the
  finer bank reason and the provider's retry recommendation — both codes, never
  messages — for a later classification policy to read. Extended again with
  optional `neutralReasonHints`, so an adapter can carry its OWN reading of a
  refusal — already translated out of its code vocabulary — and a classifier
  never has to learn which adapter refused.
- `PAYMENT_FAILURE_CLASSIFICATION_SOURCES` on `./payment`: the classification
  sources published as a value as well as a type, so a boundary schema can
  validate `decidedBy` against the kernel's own vocabulary instead of restating
  it. The type is unchanged and still derives from the same four members.
- Additive `evaluatePromotionAdjustmentsV2` API in the existing candidate
  `./promo` subpath. It chooses one best product and shipping adjustment,
  interprets product percentages as target-effective basis points against a
  trusted reference subtotal, and requires an adopter-defined product floor.
  The legacy evaluator and DB-shaped types remain unchanged for compatibility;
  downstream applications can adopt the package boundary before any separately
  flagged runtime cutover.
- Experimental `./fulfillment` normalized-fact contract with explicit schema,
  strict N/N-1 parsing, adopter-supplied canonical-status validation,
  discriminated provenance, application-minted evidence references, comparable
  provider ordinals, deterministic fingerprint/dedupe, and self-contained
  transition-conflict diagnostics with strict stream/decision validation.
- The then-current package identity and extracted-root governance evidence;
  this is historical evidence, not authorization for a separate repository or
  release channel.
- Package-local documentation and governance material for the portability
  boundary.
- Candidate and experimental maturity metadata for the package surface.

### Changed

- Marked candidate/experimental declarations `@beta` and testing-only
  declarations `@internal`, without changing package exports or runtime shapes.
  Removed the private `./testing` neutrality matcher after moving all packaged
  leak classes into the packed-artifact audit.
- Reclassified all declaration snapshots as private package-surface drift proof;
  this changes no exports, runtime behavior, dependencies, or publish refusal.
- Raised the reviewed packed/unpacked artifact ceilings by 4/16 KiB to admit
  the additive promo v2 declarations and implementation.
- Replaced public-surface and freeze language with the private package-surface
  inventory: 16 current exports have package smoke evidence but no public
  stability claim.

### Removed

- Removed the unused `./external-effects` API, implementation, snapshot, and
  self-conformance fixture before any public release. The application
  one-writer cleanup left no runtime consumer, so external-effect retry
  semantics stay adopter-owned instead of becoming a fourth core concern.

### Security

- Recorded the private vulnerability-reporting contact for this proof package.

## Release Status

Versions up to `0.11.0` were published on the npm `preview` dist-tag without
sections of their own, so the `0.12.0` section also lists the changes they
carried. A release-preparation pull request turns the Unreleased section into
the next version's section; its release tag and npm record when it is
published. No version establishes a stable package API or supported upgrade
channel.
