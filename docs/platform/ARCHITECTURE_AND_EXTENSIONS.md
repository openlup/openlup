# Architecture And Extension Boundaries

Status: maintainer page: how to change OpenLup. Reader guidance lives in the [OpenLup guide](../../packages/core/docs/guide/README.md); sections marked "Evidence" are frozen historical records.

## Platform and adopter ownership

Moved to [Architecture and ownership](../../packages/core/docs/guide/concepts/architecture-and-ownership.md#platform-and-application).

OpenLup's monorepo contains platform code, official modules, the neutral reference
application, conformance material and release tools. The reference application
is a source composition rather than the default application for adopters.

## Runtime boundaries

Moved to [Architecture and ownership](../../packages/core/docs/guide/concepts/architecture-and-ownership.md#runtime-boundaries).

The [unmounted market recipe](../../server/adapters/market-packs/marketRecipe.ts)
keeps reference identifier/name rules, address schemas, provider selection and
fallback facts in application source. Reference callers delegate through facades.

The legacy configurator's card and wallet submission share the same
[`#legacy-checkout-intent-policy` binding](../../src/checkout/composer/legacyCheckoutIntentPolicy.ts).
A deployment that uses this source flow can point that package import at its own
module exporting `LEGACY_CHECKOUT_INTENT_POLICY`. The binding supplies the fallback
locale, the shipping country and the profile mapping from the form. A supported
locale from the caller takes precedence. The wallet uses the binding's fallback
when the display language is absent or outside the legacy intent contract. The existing
[legacy intent validator](../../src/domains/commerce/configuratorIntentContracts.ts)
still governs accepted locales, domestic addresses and the required profile shape.
A mapping can return `null` when the form cannot supply a profile. The resolved
recommendation still supplies the daily energy value. The installed starter uses
its own checkout contract.

The reference [acquisition legacy drain](../../server/runtime/marketing/acquisitionLegacyDrain.ts)
gates existing command routes before target-key ports, returns a retry time and
opens a namespace after explicit end or maximum duration. It adds no provider
client, service, source-key comparison or worker.

Operational reference handlers and browser clients delegate through the isolated
[operations entries](#operations-and-diagnostics). Environment/bundle selection,
connections and the maintained domain evaluator remain in reference composition.

Marketing reference bindings load PostgreSQL routines only after bundle and
connection guards. Direct case predicates keep their existing position;
prelaunch/evidence predicates, retired factories, observed wrappers, admin auth,
raw newsletter ingress and rich prelaunch orchestration remain in the host.
Server compatibility commands retain retired signatures. The server graph admits
marketing values, identity-contract values and HTTP/BFF/marketing/communications
contract types. Only three PostgreSQL files import the optional driver; SQL,
role selection and pool ownership are unchanged.

[Partners](../../src/domains/partners/README.md) retains domain/data ownership.
Reference normalization and the three-routine store delegate through marketing;
rich managed inquiry/list/status contracts stay in source. The catch-all dispatcher
has an empty route table and leaf handlers remain source interfaces.

Marketing analytics allocation and chronology preserve source behavior. Its
analytics port retains the core owner. The reference mounts no context route.
The marketing privacy graph stays unselected, leaving a reference coverage gap;
its contributor uses local structural identity contracts without importing the
identity main entry or PostgreSQL.

The browser pricing graph reuses acquisition's pure defining file and an exact
linted edge to `shipping/thresholdPolicy.ts`, preserving validator identity.
Other internal shipping paths remain refused. Reference quote context adds
optional acquisition/shipping terms without changing other strictness.

OMS bindings keep responder/admin authorization and read governance, with the
gate before reads and audit before masking. The replacement facade's nominal
conflict bridge retains the original request and transaction receiver.
Commerce detail composition reuses the shipping runtime.

Reference review runtime retains database resources, auth, private files, lease
fencing and reconciliation. Raw upload and transactional promotion remain the
storage seams; while the generic blob port now provides optional private read
and signed URLs, it still lacks inspection, temp staging and transactional
promotion. Native `db/platform` has no hosted-feedback binding or added route.

Reference commerce effect consumers inject the existing fulfillment payload
parser, transactional scaffold and outcome mapper. The parser also serves frozen
subset handlers. Locale, presentation and provider policy remain in composition.

Invoicing reference composition selects its accounting executor and job lease,
with readiness before claim. Native collection, issue and read helpers retain
existing host identity, transport and transaction seams. Accounting collection
has an independent binding; fulfillment no longer constructs or awaits it.

Host status-map, normalized-fact and current-parcel facades delegate to core
fulfillment while retaining host names; provider status translation stays in adapters. Browser
inventories exclude platform fulfillment.

The root automatic-renewal decorator retains its static terms gate and an
overload for the package renewal-store contract. Root callers retain their
result shape and optional clock behavior. The reference binding selects this
same admission seam; PostgreSQL adapters and INSERT receipt enforcement are
unchanged.

Reference renewal execution, readback, recovery guidance, setup routes, channel
list and activation use the experimental
[reference-support exports](PLATFORM_PACKAGE_REFERENCE.md#reference-support-surface).
SDK/HTTP construction, flags and the simulator stay host-owned. Prepared attempts
re-export the package's `ProviderAttemptPreDispatchError` with one class identity.

The root [webhook helper](../../server/_lib/payment/webhookSignature.ts) retains
raw-body reading, HMAC verification, timing-safe equality and size limits.
Its HTTP binding retains the `VercelRequest` parameter and package function
identity. Provider verification and its 300-second replay tolerance stay local;
Auth and maintained mail protocols keep separate owners in
[communications](../../src/domains/communications/README.md#packaged-server-algorithms).

Reference verified payment ingress remains explicit and default-off. Its first
receipt stores the adapter fingerprint; replay/hooks reuse that durable instant.
Status and verify routes retain original checkout identity, continuation
credentials and private response schema. The opt-in repair view retains exact
guardrail exemptions. Payments imports HTTP/BFF as types and retains the injected
responder's envelope and context. No default profile is changed.

Opt-in reference catalog routes read per-locale snapshots. Browser promotion
clients/dialogs avoid the server barrel. The subscription page uses the currency
exponent in both money-formatting paths. Static and subscription profiles gain
no implicit catalog route.

The selected-basket builder persists acquisition expectations separately from
quote terms, reusing the SSR-safe codec and pricing-policy predicate. Accepted
edits clear expectation/consent but retain customer facts; endpoints, caches and
draft keys are unchanged. Shipping bindings retain geographic/source/tax checks,
conflict identity, country defaults and flat-rate validation/error mapping.
Selection, manual entry, pickup search and bundle availability rendering remain
reference UI rather than npm exports.

Marketing-sync mapper construction, journal/admission, leases and provider
translation retain adapter ownership. Existing implementations gain no new
obligations; default composition is unchanged. Canonical lifecycle details stay
with [marketing sync](CANONICAL_CONTRACTS.md#neutral-marketing-sync).

Communications reference admission uses core readiness and binds selected
callable identities. Independent identity/outbox admission grants no
communications authority; schema inventories remain presence metadata rather
than ACL/body proof. The admin native-evidence panel stays separate from its
managed historical list. The disposable browser reuses it through a closed
inventory without a reusable UI export or default operator profile.

The OIDC reference recipe reuses reconcile, actor-scoped profiles and live
membership. Routes retain observed mutation policy; startup registers verifier
observations. Reference identity admission uses bundle-specific inventories,
mounted typed bindings and installed-version identity. It preserves observed
packages, dispatches the admitted table without handler substitution and runs
admin preflight with the admitted authorizer. Candidate/host/ambient environments
must agree. The public deployment-policy alias remains before effects.

The disposable identity host awaits admission and uses a route-scoped policy
alias with the public fallback outside owned async scope. Host, same-origin JSON
and method checks precede body adaptation. Mail uses private captured files.
The subscription reference shares a `CustomerAuthProvider` and query client
across routes; adapter loading is selected lazily. Managed callbacks remain
SDK-owned. [Browser identity](IDENTITY_BROWSER_REFERENCE.md) owns persistence keys.

Reference privacy composes identity and the subscriptions veto on one executor.
Direct and managed mounts retain the observed admin-mutation wrapper, including
supplied handlers, with preflight after policy and a handler-level authority
check. Settings imports only contracts/client code and keeps readback in
subject/session-keyed memory.
The [mounted cutover witness](../../tests/postgres/privacyRequiredContributorsMountedCutover.test.ts)
exercises route admission, receipt reconciliation, and rollback.

The direct operator store redeems invitations and challenges in one transaction.
Reference defaults and caller-composed routes use the admin-mutation wrapper and
injected session-binding factory. The shell maps a neutral session subset and
initializes managed clients lazily. [Identity](../../packages/core/docs/guide/concepts/identity.md#direct-human-login)
owns source challenge, callback and recovery detail.

Managed email association assesses settings after principal lookup, before email
lookup/writes and on conflict retry. Reference bindings parse the provider
allowlist and share the cache by origin/key/declarations. Direct composition uses
actor-scoped linked-profile reads and verifier-result-only policy without settings
requests. The managed soft-account store binds settings independently of bundle.
Provider SDK construction remains in adapters.

Invitation DTOs remain in browser contracts. Direct commands use the trusted
transaction lane; the reference browser validates active managed and complete
pending results. Shared authentication and admin `me` pass only verified
principals to membership authorization.

`npm run lint` enforces [source import boundaries](../../eslint.config.js).
Packages import only their own directory and declared exact core exports.
Workspace imports use declared subpaths, never relative package internals.
Domain production source cannot import the named SDKs or adapter/infrastructure/
runtime/route code; tests may compose adapters. Portable core/UI/outbox source
retains the SDK restriction. Platform's PostgreSQL and S3 adapters load optional
peers; other SDK factories are injected. Checks cover literal/plain-template
imports, exports, dynamic imports, `require` and `module.require`, including
types. Variable/aliased specifiers still need review. Provider UI lives with
adapters and exchanges domain contracts with its host.

The structural industry-name rule covers explicit pet/dog/cat name components
and literal types in portable production source, with no semantic/dataflow claim.
See [contribution checks](../../CONTRIBUTING.md#contribution-checks).

Identity retains flat server files and a separate browser subtree; routes supply
flags, redirect policy, schemas, clients, mail and copy. Managed preflight keeps
the machine-write fence without extending direct operator tokens.

The reference invoice panel uses its authenticated summary client, session gate,
query/retry behavior and closed diagnostics. Runbooks and mutations stay host-owned.
Former runtime paths remain thin bindings for the packaged BFF envelope, observed
context, health route and job ledger, retaining reference policy/copy/contracts.
The reference outbox delegates to the rail; event vocabulary and effect handlers
remain in composition.

The four public marketing-sync families expose profile sync, consent readback,
erasure and local-authority consent push. The reference payment webhook’s
`readRawBody` binding retains the package function object; the other four
generic names are re-exports.

Evidence (historical record, 2026-11-13):

The [R1 record](plans/oss-m18-r1-partner-acquisition.md) and
[R2 record](plans/oss-m18-r2-reference-delegation.md) distinguish unchanged
contribution and reference delegation from separate version preparation. Rich
managed CRM/UI transitions, customer conversion, marketing opt-in and partner
privacy export/erasure are outside this port's capabilities. An actor UUID is
SQL input, not administrator membership. The actual host must establish its
authority before resolving this port.

The browser-safe `@openlup/platform/marketing` entry also owns JSON-LD
serialization and graph construction, URL/hreflang derivation, ordered head data
and plain contact/legal projections. Applications supply identity, origin,
locale, images, routes, document wording and processor disclosures. The type-only
`@openlup/platform/marketing/contracts` entry carries organization, content slot and
formatted offer types without runtime initialization. Import `ProductOfferFacts`
there when only the type is needed. The marketing entry still exports that type.
Use `@openlup/platform/catalog/contracts` for `CatalogQuantity`.
The marketing entries leave rendering, environment and route configuration,
provider clients, document mutation and content policy to the host. Package browser proofs
and the cold installed consumer exercise these boundaries.

Both privacy factories preserve structural compatibility with identity's
`PersonalDataContributor`, checked by the existing marketing compiler witness.
Strict installed-consumer compilation keeps this server entry independent of
`pg` and `@types/pg`; only its `/postgres` entry selects that optional peer.

The commerce browser entry contains schemas, pure helpers and port declarations;
its `/contracts` entry remains type-only. The `/commerce/server` entry
is the separate Node-only home for handlers, use cases, stores, adapters and
engine composition. Browser bundle proof checks the complete commerce runtime
graph. The additive `pricing/browser` entry directly exposes the existing quote
primitive factory, acquisition capability/expectation/terms/resolved-terms
validators, the shipping-terms validator and the `deriveSubscriptionUnitPrice`
display estimate. Acquisition reuses its pure defining file; the estimate reuses
its defining file, whose module closure adds the pricing contract constants and
the zod `jitless` setting. A tree-shaken production bundle contains that call
only when it uses the estimate; evaluating the whole entry (dev pre-bundling,
unbundled ESM, Node) applies the setting, which changes no parse result.
Shipping uses an exact linted edge from `pricing/browser/index.ts` to
the existing pure `shipping/thresholdPolicy.ts` owner, preserving validator
identity without the shipping handler/Node HTTP declaration closure. Other internal shipping paths
remain refused. The complete browser graph imports neither Node
built-ins nor the Node-only pricing root. Reference quote context binds optional
shipping/acquisition terms without changing its other fields or strictness. The customer-default consumption guard reads the package implementation
so its unapplied-evidence and forbidden-payload assertions retain their meaning.

OMS host handlers bind generic package factories to the existing responder and
admin authorization. Read governance remains host-owned, with its gate before
reads and audit before masking. The replacement facade delegates to the existing
fulfillment handler through a nominal-conflict bridge that retains the original
request and transaction receiver. Creation records no arrival or subscription
lifecycle transition. The browser-safe `commerce` entry exposes schemas and pure
models and reuses the existing pricing/contracts version export. Node-only
`commerce/server` owns handlers, managed stores/adapters and detail composition
that reuses the shipping runtime. The built browser graph is bundled without
Node externals in its package boundary test; commerce/contracts stays type-only.

The Node-only `@openlup/platform/commerce/server` effect consumers accept the communications owner's existing payload
parser, transactional-email scaffold and outcome mapper through typed host
bindings. The reference binds the existing fulfillment payload parser, transactional scaffold
and outcome mapper; commerce defines no second implementation. The fulfillment
parser is exported unchanged and also serves the frozen subset handlers. Reference-only test fixtures exercise recipient, dedupe and
provider-refusal outcomes. Neither these helpers nor the commerce registry
construct a new worker, emitter or runtime schedule. Locale, presentation and
provider policy remain in the reference composition.

The shared root [webhook HTTP helper](../../server/_lib/payment/webhookSignature.ts)
retains raw-body reading, HMAC verification, timing-safe equality and body-size
limits for existing callers. Its unused provider-specific signature verifier
has retired; provider verification remains inside the opt-in package adapters.
The six generic helper cases remain in the root witness.

## Extension seams

Moved to [Choose an extension seam](../../packages/core/docs/guide/how-to/extend/choose-an-extension-seam.md#extension-seams).

Do not turn a local adapter or a one-business rule into a required platform
dependency. Do not remove a platform capability merely because one adopter
customizes it: the platform remains responsible for a complete useful module at
its own boundary.

In the reference source, application domains under `src/domains` or
`server/domains` bind through `#application-domains`; `src/lib/coreDomains.ts`
names the platform's core domains, and the public binding registers none.

## Provider recipe contract

A provider recipe is a self-contained, source-owned provider integration. Adopters copy it into their own `owned/` adapter tree and verify it against their installed `@openlup/platform`. The reader view is [Install or scaffold a provider recipe](../../packages/core/docs/guide/how-to/extend/provider-recipes.md). Recipes build on the Tier 1 enablers: neutral domain ports, the shared `@openlup/platform/adapter-kit` protocol primitives (hardened fetch, OAuth2 token management, cooldown, webhook crypto) and the `@openlup/platform/*/testing` conformance kits, including the accounting and observability ports and their kits.

### Recipe placement

- All new provider integrations are authored as provider recipes in the dedicated public catalog repository [`openlup/recipes`](https://github.com/openlup/recipes) (`<domain>/<provider>/`, or `multi/<provider>/` for multi-domain providers). No new vendor-specific subpath is added to `@openlup/platform` or `@openlup/core` without a topology trigger under the [package placement decision](#package-placement-decision-canonical); the existing opt-in reference adapters remain contract witnesses.
- The existing opt-in email subpath may also ship a ready test-mode sender, so that a store owns its settings and not a copy of the sending code. It adds no package, public subpath or vendor SDK. Every other provider stays a recipe.
- The former monorepo incubator under `recipes/` is retired in favor of `openlup/recipes`; `recipes/README.md` redirects contributors and agents to `https://github.com/openlup/recipes` and `openlup recipe list --registry official`.

### Recipe dependency and isolation rules

Every file under `recipes/` must obey all of these rules:

1. **Public `@openlup/*` imports only.** Recipes import only declared public exports of `@openlup/core`, `@openlup/platform` and `@openlup/outbox`, plus Node built-ins in `server/` and `tests/` and relative files inside the recipe. Relative imports reaching outside `recipes/` (into `packages/*/src/`, `server/`, `src/` or `examples/`) are forbidden.
2. **Zero transitive vendor SDK dependencies by default.** `sdkPolicy` is `zero-dep-fetch` (REST/JSON over an injected `fetch` implementation) or `injected-structural-client` (a narrow 3–8 method TypeScript interface supplied by the host). Recipes never pull vendor SDK trees into core or platform and never bundle credentials.
3. **Zero ambient environment or network access.** Recipe `server/` and `browser/` code never reads ambient runtime environment variables or calls ambient global `fetch`. Configuration, credentials (or per-call credential resolvers), `fetchImpl` or client, and `clock` are injected.
4. **Inert cold import, default off.** Importing a recipe module performs zero I/O, registers zero HTTP routes, installs zero schedules or workers and mutates zero global state.
5. **Transport and redirect hardening.** Every outbound mutating HTTP request passes `redirect: "error"`, enforces HTTPS origin pinning, bounds response body size and sanitizes provider errors to allowlisted diagnostic codes (`^[A-Z][A-Z0-9_]{0,63}$`).
6. **Strict redaction and transient secrets.** Raw provider payloads, headers, credentials, payer personal data and `TransientSecret` handoffs never appear in logs, `diagnostics`, `persistence` or a thrown `Error.message`.
7. **Strict server and browser split, when UI exists.** Browser code lives only in `browser/`, imports zero Node built-ins and zero `server/` modules, provides explicit degraded and fallback states, loads external scripts lazily and declares its minimal required CSP directives in `<recipe>/browser/csp.json`.
8. **Multi-domain isolation.** Multi-domain providers share a private `core/` transport and authentication layer while exposing independently selectable domain facets with isolated failure and quarantine boundaries.

### Recipe manifest

- Every recipe contains a `recipe.json` that conforms to `recipes/schema/recipe.schema.json`, and a `<recipe>/browser/csp.json` that conforms to `recipes/schema/csp.schema.json` whenever `browserSurface.kind` is `adapter-component`.
- `recipe.json` declares `schemaVersion`, `id`, `domain`, `providerKind`, `displayName`, `openlupPlatformRange`, `contractImports`, `conformanceRunner`, `sdkPolicy`, `egressOrigins`, `webhookAuth`, `browserSurface`, `staticCapabilities`, `liveQualification` and `files` (including `allFiles` for deterministic copy-into-app tooling).
- Recipe tests mechanically assert that `recipe.json#staticCapabilities` matches the adapter's deterministic, serializable static capability projection. The projection omits non-JSON function fields such as `assessMandate` and models host-configured fields through `supportedCurrenciesPolicy`.

### Recipe four-stage proof

No recipe is listed as `verified` in `recipes/index.json` unless its test suite passes offline with:

- **Stage 1:** a cold-import zero-I/O check, and zero-I/O refusals (`providerRequests === 0`) for unsupported currencies, countries and operations and for missing required inputs.
- **Stage 2:** the official Tier 1 domain conformance runner (`@openlup/platform/*/testing`), including scripted transport faults, replay and idempotency, and webhook safety probes. For payment recipes, fingerprints are 64-character lowercase hex (`/^[0-9a-f]{64}$/`), `providerOccurredAt` is populated from the provider timestamp and never synthesized from receipt time, and async `close()` on a provider with `readback: "unsupported"` returns `pending` or `unknown` and never fabricates a terminal `failed`.
- **Stage 3:** a real-flow mount proof (`<recipe>/tests/mount-proof.test.ts`) that wires the recipe into real `@openlup/platform` rails through public `@openlup/*` exports only (for payments: `createPaymentProviderRegistry`, `createVerifiedPaymentIngress` and a `createPostgresProviderPaymentRail.execute()` redaction proof), plus a negative control proving that detaching or misconfiguring the binding makes the proof fail.
- **Canaries and planted defects:** synthetic secret and personal-data canaries scanned across `{ execution, persistence, diagnostics, thrownErrors }` with zero occurrences, raw or URL-encoded, including transient session tokens; and at least two planted-defect mutation checks proving that signature and zero-I/O checks cannot be silently bypassed.
- **Stage 4, separate:** `LIVE_QUALIFICATION.md` documents test-account activation, webhook signing verification, host HTTP acknowledgement quirks and dashboard readback. An offline pass never claims live readiness.

### Recipe compatibility and ownership

- Merchants adopt recipes through source ownership: they copy a recipe into their repository's `owned/` adapter tree and verify it against their installed `@openlup/platform` version (`openlup recipe verify`).
- `recipes/index.json` records, in `testedAgainstPlatformVersion`, the exact `@openlup/platform` version each recipe passed conformance against. A recipe that fails against a newer platform release takes the status `unverified-for-version` instead of silently claiming compatibility.

### Recipe contract enforcement

- **Schema validation:** `@openlup/platform/recipe-guardrails` (`RECIPE_SCHEMA_V1` and `CSP_SCHEMA_V1`, mirrored in `openlup/recipes` `schema/`) validates manifests in recipe verification tests and `openlup recipe verify`.
- **Strict TypeScript:** `openlup recipe verify` runs isolated `tsc --noEmit` on each installed recipe, and `openlup/recipes` CI runs strict TypeScript across the catalog; Vitest strips types and cannot substitute for it.
- **Import boundaries & static guardrails:** `openlup/recipes` CI enforces import boundaries and static guardrails (`@openlup/*` public exports only, zero ambient env reads or ambient global `fetch`, and Node-free `browser/` surfaces), and `openlup recipe verify` re-checks static isolation in adopter applications.
- **Native loading:** relative imports in a recipe use the `.ts` extension of the file on disk. The starter host runs TypeScript without a bundler, so Node must resolve every import. Vitest rewrites `.js` imports and cannot substitute for this check.
- **Installed-version verification:** `openlup recipe verify` checks manifest parity, static isolation, isolated TypeScript typecheck, the installed platform range and Stages 1–3.

## Run an adapter conformance check

Moved to [Run an adapter conformance check](../../packages/core/docs/guide/how-to/extend/adapter-conformance.md#run-the-example).

Keep the existing owner suites for exhaustive conformance, consent push,
durable-store atomicity and host wiring.

The corrected adapter passes all three email fixtures.

Evidence (historical record, 2026-11-13):

Copy the complete [red-to-green Node example](communications-conformance.mjs)
into a consumer with a version of `@openlup/platform` exporting the helper, then
run `node communications-conformance.mjs`. It first constructs a deliberately
bad offline adapter that reports a failed send as accepted. The runner refuses
it with `COMMUNICATIONS_CONFORMANCE:email_fixture`, asks the implementer to match
the expected outcome and provider response, and names the recheck function.
The corrected adapter retains the failure and passes all three email fixtures.
The same executable file runs inside the isolated packed consumer; the
[focused witness](../../packages/platform/test/communications/adapterConformance.test.ts)
also applies defects from the existing marketing-sync conformance helper.

## Find consumer evidence for an export
Evidence: historical record, 2026-11-13. Not reader guidance.

Every code export's existing `packageSurface[export].packageSmokeEvidence` in its
installed `release-gates.json` remains the evidence source. The
[documentation contract](../../packages/core/scripts/documentation-contract.ts)
already binds source witness paths to the package's surface table. The
[consumer evidence projection](../../scripts/packages/consumer-evidence.mjs)
reads that same metadata and the selected manifest without storing another
catalogue. Copy that pure helper locally as `consumer-evidence.mjs`, then save
the following consumer-owned script as `show-evidence.mjs` and run
`node show-evidence.mjs` from the application root:

```js
import { readFileSync } from "node:fs";
import { consumerEvidence } from "./consumer-evidence.mjs";
const directory = "./node_modules/@openlup/platform";
const read = name => JSON.parse(readFileSync(`${directory}/${name}`, "utf8"));
console.log(JSON.stringify(consumerEvidence(read("package.json"), read("release-gates.json")), null, 2));
```

The JSON contains one row for each code export (the manifest export has
none), its original source witness
paths, maturity and a `consumerCheck` executable/argument array. Run that array
from the consumer directory to import that installed entry with its selected
peers. An import failure identifies an unavailable artifact, dependency or entry;
fix that installation and rerun the same check. Passing proves resolution and
evaluation only. It does not execute source tests or prove declarations, browser
safety or behaviour. Each `sourceCheck` maps the original witness paths directly
to a Vitest invocation in that package's matching source directory, after its
stated install/build prerequisites. Tests are not assumed to ship in the tarball.
Use the conformance
runner above with your own fixtures for adapter behaviour. The projection's
[deterministic tests](../../scripts/packages/consumer-evidence.test.ts) cover all
current core, outbox and platform code exports and refuse missing evidence.

## Source ejection

Moved to [Take ownership of a copied component or page](../../packages/core/docs/guide/how-to/extend/eject-source.md#check-for-a-seam-first).

The [adopter recipe](../../packages/core/docs/guide/start/adopt-from-npm.md#compare-at-first-adoption-and-upgrade) owns the
comparison and extension-disposition steps.

## Package architecture

OpenLup ships its platform as `@openlup/*` npm packages. This section is the
contract every package follows as it is extracted. The installed manifests,
exports and guides identify the selected version's available capabilities.
Rules that need a contract the kernel does not export yet say so.
Compatibility follows each surface’s classification (see
[Compatibility posture](#compatibility-posture)).

<a id="modules-and-distributions"></a>

The experimental tax port lives in `@openlup/platform/tax/contracts`.
Its server entry `@openlup/platform/tax` owns request preparation, coverage
reconciliation, the local rate-table adapter and offline adapter conformance.
Applications own sourcing, coverage declarations and adapter selection.

### Package placement decision (canonical)

A module is a capability or infrastructure responsibility with an owner, public
entry, ports, data obligations and conformance evidence. A package is an npm
distribution artifact. Several controlled modules may share a package; one
module does not require one package, and a capability is not split into a
package per process. Grouping changes neither ownership nor transactional,
idempotency, recovery or schema boundaries.

The intended distribution roles are:

| Distribution | Role and adoption boundary |
| --- | --- |
| `@openlup/core` | Existing I/O-free kernel and the isolated, tool-only installed-context executable; retain its published coordinates and kernel exports. |
| `@openlup/outbox` | Existing outbox rail; retain its published coordinates and algorithm owner. |
| `@openlup/platform` | Backend distribution for the runnable foundation and declared module subpaths, including identity. |
| UI | Target distribution role; this does not reserve an npm name or establish a published library. The foundation shell remains reference-application source. |

These are distribution roles, not proof that an artifact is published. The
[package catalogue](../../config/openlup-packages.json), selected package
manifest and export map establish the repository's declared set; release and
registry evidence establish publication. Identity currently lives in
`packages/platform/src/identity/`, with declared
`@openlup/platform/identity` and `@openlup/platform/identity/contracts`
subpaths. Use the isolated contracts entry for browser-safe contracts and
verify the installed version's exports. Only genuinely shared contracts belong
in core; importing platform as a whole is not a browser-safety guarantee.

The `openlup-context` executable is a narrow tool-only distribution decision:
core already reaches installed consumers, so it carries offline context lookup
without a new package or service. When explicitly invoked, its Node built-ins
search core's installed reader guide and package instructions, READMEs,
changelogs, declarations and exports. No kernel export imports the executable;
all kernel imports remain I/O-free and browser-safe. Lookup results locate
evidence and grant no policy or execution authority. This exception does
not permit Node dependencies or I/O in kernel contracts or logic.

Place a new module at declared subpaths of `@openlup/platform` by default.
Use core and outbox only for their defined roles above. UI remains a future
artifact role, with no current name reservation or bootstrap obligation. Record
placement and the topology-trigger check in the pull request's task record.

A separate package needs evidence: incompatible peer ranges in supported cold
installs; a genuinely different browser/edge/Node runtime; measured
installation or native-build cost; a different maintenance or release lifecycle;
or an actual independent consumer poorly served by subpaths. First
assess whether an isolated subpath suffices; for adapters also consider an
existing port, optional peer or application adapter. A provider name alone is
not a trigger. Record the evidence and compatibility and maintenance ownership
in the pull request's task record. A trigger requires an explicit maintainer decision under
the applicable authority; it grants no authority to create, bootstrap or
publish a package. A
new npm name also needs the maintainer's manual bootstrap before its first
release, not before its contribution PR; follow
[package release setup](../../.github/VERSIONING_AND_EOL.md#package-releases).

Size growth is not a topology trigger. When measured growth exceeds a cap,
raise that cap in a reviewed change that records the measured size and the new
budget; follow [Package artifact limits](../../.github/VERSIONING_AND_EOL.md#package-artifact-limits).

The opt-in Node `payments/stripe` example follows the same placement decision:
it shares the platform package's release and maintenance owner and composes M07
payment ports. The host injects a structural client, secrets and mode; no SDK
import, dependency, environment policy, default binding or new npm lifecycle is
added. Refund creation is offered only when the client has `createRefund` and
`listRefunds`. Authorization/capture separation is unsupported;
exact absence is omitted because the donor search cannot prove completeness.
Cancellation is offered only when injected. Account readiness stays pending
owner TEST evidence. See [the payment adapter contract](CANONICAL_CONTRACTS.md#opt-in-payment-example)
and [A2 ledger](plans/oss-a2-payment-adapters.md).

The vendor subpaths also expose the eleven bounded experimental
[reference-support helpers](PLATFORM_PACKAGE_REFERENCE.md#reference-support-surface).
The root execution/readback bindings consume those contributed implementations
instead of retaining duplicate algorithms. Reference flags, SDK construction,
payer fallback, repair handoffs and localized return presentation stay with the
host. Capability projections reuse package facts without adding a neutral seam;
the shared no-charge error retains genuine class identity across the boundary.
This adds no package, dependency, migration or neutral payment export.

The opt-in Node `payments/tpay` example shares that package lifecycle and M07
boundary. The host supplies HTTP and certificate I/O, credentials, callback URLs,
mode and Model O policy. Bank/code attempts and Model O alias charges are
supported when the host supplies transient payer and method selection through
the canonical M07 P3 attempt input. Missing required context refuses before
dispatch; only neutral facts cross the return boundary. It also provides verified
observations and transaction-ID readback. There is no SDK, environment reader,
default activation, complete absence search or recurring-card offer. Certificate
validity and signed notification freshness are verified; account readiness
remains `verification_pending` until owner TEST readback. See the [A2 ledger](plans/oss-a2-payment-adapters.md#o-p2-boundary-and-named-deltas).

The A1 email adapter follows this placement decision at the opt-in Node subpath
`communications/resend`, within the existing platform release
and maintenance lifecycle. It adapts the existing guarded email transport,
observation port and delivery reconciliation runner. Internal POST/GET helpers
are not public exports; host policy and persistence stay outside the adapter.
Injectable fetch requires no SDK peer or new dependency. No independent lifecycle,
incompatible peer or runtime split has been demonstrated. The neutral root and
browser contracts entries and the incumbent reference adapter remain unchanged.
See [the protocol contract](CANONICAL_CONTRACTS.md#opt-in-node-protocol-adapter)
and [A1 ledger](plans/oss-a1-communications-adapters.md); importing this subpath
installs no route, schedule or sender binding.

The opt-in Node `communications/klaviyo` subpath uses the same platform
release and maintenance owner. Its single factory implements the existing
neutral marketing-sync and consent-push contracts without an SDK, new package
or dependency. Provider payloads, revision, credentials and remote mappings
stay inside that subpath; root and browser entries retain type-only neutral
contracts. A host supplies current local authority and atomic account storage;
no lifecycle callback registry, default binding or background executor is added.
An unresolved journal or cooldown requires host reconciliation. Account-specific
capabilities remain pending until TEST evidence establishes safe effects;
[the canonical adapter boundary](CANONICAL_CONTRACTS.md#opt-in-singleton-marketing-adapter)
and [A1 evidence](plans/oss-a1-communications-adapters.md#p2-opt-in-singleton-marketing-adapter)
describe the remaining limits.

### Package kinds and dependency direction

Moved to [Architecture and ownership](../../packages/core/docs/guide/concepts/architecture-and-ownership.md#packages-and-dependencies).

Declare each package's `kind` in `release-gates.json` and the readiness manifest.
Apply the [canonical placement decision](#package-placement-decision-canonical)
to packages and logical modules inside a distribution. The platform foundation
declares `rail`; its publishable catalogue entry joins the package release set
without establishing that a registry release occurred.

- Cross-capability flows use declared ports, contracts, rails and maintained
  orchestration. No capability may depend on another capability's implementation
  or use cases; a public index does not legalize a forbidden dependency.
- Grow the kernel only for shared contracts. A single-module contract stays
  there unless application composition needs the shared seam.
- Default stores use a structural SQL executor; provider-specific stores stay
  behind explicit adapter boundaries.
- New kernel validation contracts use `StandardSchemaV1`; existing kernel
  exports are `zod` schemas.

Module grouping must not rewrite historical kind metadata or bypass validators.
Separating artifact identity from module responsibility requires its own reviewed
compatibility change before a second capability is admitted.

### Internal boundaries and adapter isolation

Native OMS and returns PostgreSQL adapters belong to the `commerce/server`
module; it admits the public `data` entry as types and the pure
`pricing/contracts` entry as values. Opt-in native quote composition uses the
public `tax` entry for owned evaluation and adapter verification. The native customer-support journey adapter
and portable read codecs belong to `account-support`, whose public `data` edge
is a value dependency. These permissions apply to the enclosing modules, so the
codec directory has no separate empty-edge graph row. Its browser bundle witness
permits inputs only from `src/account-support/read-contracts/` and the `zod`
package; a data, server or Node dependency must not enter that bundle. The
existing type-only `account-support/contracts` boundary remains separate.

Risk's browser module has no server edge. `risk/server` consumes risk contracts as types
and the public pure commerce money projection; its data executor dependency
is type-only through the public data entry. The type-only `risk/contracts`
entry contains no runtime imports, loaders, Zod or server dependencies.
The Node entry also consumes M03's `identity/contracts` entry for privacy
document/obligation validation and types. Identity server and internal modules
remain forbidden, and the risk browser module receives no identity edge.


The browser-safe `@openlup/platform/commerce` entry exports only schemas, pure
helpers and ports. Its graph never imports `commerce/server`; a browser bundle
and source-boundary witness enforce the split. The Node-only server entry
reuses the existing paid-fulfillment factory through `fulfillment/index.js`.
Only files under `commerce/server/` admit that value edge in the module graph.
Locale remains a host-supplied type parameter, with no communications server
dependency or optional PostgreSQL types.
Commerce/contracts retains its isolated type-only surface. Outbox rail
composition is an injected `uniqueRegistry` function, bound by the reference
host to `@openlup/outbox`; the platform adds no rail dependency or copied
composition algorithm.

The Node-only commerce server entry also exports `tryCompensate` with an injected
`CheckoutCompensationPort`; the reference compensation file re-exports the same
function. Reservation release, promotion cancellation and conditional
abandoned-order cancellation retain their ordering, keys, reasons and best-effort
warnings. Persistence and payment execution stay host-bound. The cold consumer
exercises installed compensation.

The server entry also owns checkout handlers, runtime and the shared paid-order
saga. Its additional value edges are pricing, shipping and promotions; HTTP and
BFF edges remain type-only. Host schema/response, subject, metadata, starter-policy
and existing payment callables are explicit bindings; host configuration and
application routes retain their owners. Saved-method alias and recurring metadata
use host-defined string type arguments, preserving reference wire values without
publishing provider unions. Offer binding precedes quoting, accepted
shipping/acquisition terms require acceptance, and scoped contention or uncertain
dispatch cannot authorize compensation. Neutral conformance and reference binding
suites cover those seams. The cold consumer also exercises installed continuation.

Generic draft/finalize/intent/resume stores, cancellation and sweep adapters also
live at the server entry; structural clients and host schemas/projections preserve
RPC arguments and table filters. Phone normalization is injected and verified
identity is stamped last. Bounded recovery classifiers inject subject admission
and compare shipping terms, while token state classification grants no route
authority. Recovery services, projection and application routes retain their
owners. The C2 release handoff is to be released; unit recorders do not prove SQL
atomicity or active-subscription preservation.

The physical-table availability projection also lives at commerce/server over a
structural query client and a required host provider predicate. Its pure ladder
is browser-safe commerce; SDK narrowing stays in the reference adapter. The
physical port and any host `functionMissingFallback` are separate capabilities
without the ATP guarantee: they do not subtract due subscription demand or
channel exposure.
The reference reservation allocator imports M06's policy, retaining scoped lock-error
translation and original retry keys locally. The existing M06 normalized read
composition passes its selected port through unchanged; PostgreSQL binds the
native ATP reader when the host supplies `stockSourceKey`. Private preview
transport remains host-owned.

Effective bundle selection reuses pricing's half-open authority through its
public server entry, adding the catalog → pricing value edge. The dependency is
acyclic; pricing owns no runtime catalog edge. The opt-in adapter keeps effective
SQL internal and leaves browser contracts type-only and incumbent SQL unchanged.

Inventory remains a non-adapter entry with no catalog import; its bundle-stock shapes are declared structurally. Admin handlers bind host response writers, and native reads require the provider value and validator. The new-purchase projection takes normalized reads, host defaults, fallback, observation and availability calculation; transports and cycle writers retain their owners.

Reservation policy has an unchanged server counterpart; the reference keeps browser-safe local values and forwards DTO types only. The native renewal reservation factory takes a structural executor and preserves its fenced reserve/release/expiry SQL, defaults, errors and readback. Its inventory-only port does not own subscription cycle, anchor, due or attempt writing.

Catalog now also owns fixed-bundle application/admin factories at its existing
entry. Its http/bff inputs remain type-only. The native read store takes the data
entry's executor without constructing a driver or pool; the native writer uses
data's role-free pooled transaction lane at runtime.

Effective bundle selection adds the pricing value edge described above;
there is no promotions edge. Reference wrappers bind
existing schemas, operation spec and shared admin kit, stock/lifecycle helpers,
versions and the RPC error constructor. Browser-reached schemas retain their
reference owner and never re-export the server entry; catalog contracts expose
plain bundle DTO types. Catalog server is now an adapter because its declarations
reach optional pg types; runtime import and executor reads still work without
peers. Contracts remains a non-adapter. Catalog owns the native writer, pooled
transaction binding, shared RPC marshalling and error constructors. Host
authorization, response mapping and managed transport remain reference-owned;
sparse SQL projections add no
installation chain or migration.

The promotions module has value edges to pricing through
`pricing/index.js`, for acquisition selection/binding and protocol constants, and
to `shipping/index.js` for the opt-in pure threshold policy. Pricing has only a
type edge to shipping for promise DTOs; it injects the orchestration callback
and has no promotions runtime edge. The existing subpaths suffice: no package,
peer, adapter classification or release-budget change is needed. See
[parity seam contracts](CANONICAL_CONTRACTS.md#m05-parity-seams). Type-only
edges to data, http and bff describe the injected executor and shared admin-kit
interface. The native store does not construct a client, so it needs no data
value edge. Its declarations reach optional pg types through data; cold consumer
classification therefore treats the server entry as an adapter. Contracts remain
dependency-free and non-adapter. Reference wrappers retain financial floors,
customer semantics, eligibility interpretation, request projection, telemetry,
currency validation and the existing shared admin kit/error constructor by
identity. Neither the kit nor managed adapters move into promotions. Core remains
the sole evaluator; claim writing and mounted acceptance retain their owners.

The foundation boundary work starts from its existing directories and entries:
`http`, `bff`, `scheduler`, `blob`, `data`, `migrations`, `job-ledger`, `kernel`
and `composition`. Retain the corresponding public subpaths. Helper directories
do not automatically constitute separate capabilities; inventory their existing
characterized dependencies, including type dependencies, before enforcing the
allowed graph. No foundation wrapper directory or extra runtime registry is
required.

Within a module, imports may use its internals. Between modules, production
imports must use the target's declared entry and the allowed dependency graph.
This includes type imports and supported literal dynamic imports or `require`.
An alias or re-export must not conceal a deep import or a forbidden capability
implementation dependency. Not every internal module needs an npm export.

The storefront proof registry lives at `storefront/registry`. The platform
module graph marks its nested entry `internal: true`, and the package boundary
check requires it to stay outside the npm export map. Lifecycle and storefront
test support reach it through its `index.ts` via their declared graph edges.
The registry owns the flow, capability and finding types. Lifecycle re-exports
them for existing consumers. The registry depends only on the storefront anchor
type. The stable storefront browser entry is isolated from the registry.

The later foundation implementation must enforce these boundaries through
existing ESLint and import-map tests, using ast-grep only for a gap those cannot
express. Prove allowed own-internal and permitted neighbour-entry imports,
refused neighbour deep imports (runtime and type), and refused directions or
capability implementation imports even through a public entry. Cover alias and
absolute-path escapes within the mechanism's supported syntax. Control changes
need their applicable owner authority; this contract does not install new rules.

Installing a distribution does not activate all its modules. A nonadapter
import must not read provider environment, initialize a client or execute SQL.
An unselected adapter must not require its SDK. A selected adapter must refuse
explicitly when its required SDK or configuration is missing. Subpaths do not
split installation of ordinary dependencies or guarantee tree shaking. The
[packed-consumer proof](../../CONTRIBUTING.md#required-and-raw-checks) must
establish physical SDK absence and declaration usability, not just source scans.

For a separate integration artifact, follow the canonical
[package placement decision](#package-placement-decision-canonical).
Generic supported orchestration remains the platform's responsibility.

### Contributions, seams and readiness
`createMarketingContribution` in `@openlup/platform/composition` describes selected
callables under the `marketing` capability, providing `./marketing`,
`./marketing/contracts` and `./marketing/server`. Its runtime dependency is
`identity` through `./identity/contracts` for obligation validation. Handler
registrations become frozen descriptors
without `handle`; namespaced ports, routes and triggers retain supplied callable
identity. Null ports stay required without a binding, and duplicate handler,
schedule or route identities refuse. Construction invokes no callable and
installs no worker, route or schedule; host admission and installation remain
application-owned.

`createCommerceContribution` in `@openlup/platform/composition` declares the
installed `./commerce`, `./commerce/contracts` and `./commerce/server` entries
under the `commerce` capability. Its namespaced ports describe the selected
existing callables; routes and triggers share those same executors. Duplicate
handler, route or schedule identities refuse before map construction. The
[reference binding](../../server/runtime/public-reference/m11CommerceBinding.ts)
adds native recovery through the existing adapter and accepts already-bound
package operations with their host schema requirements. It creates no checkout,
payment, inventory or fulfillment engine. Schema admission and host installation
remain separate from this inert declaration.

The M05 contribution is a structural declaration over supplied bound callables,
not another domain or activation registry. Its three contributions retain the
`catalog`, `pricing` and `promotions` identities. Ports and bundle routes retain
actual function identity for the existing readiness checker. The reference binding
selects native stores and delegates operator verification through the existing
identity binding; no default dispatcher or authorization control changes. The
package contribution imports readiness types only, so no new cross-module edge
is needed. Missing selected callables or stock refuse, and incomplete/unknown
schema observations cannot admit the candidate.


The local outbox contribution implements these rules through the
`@openlup/core/readiness`, `./outbox` and `./standard-schema` subpaths.
The publication catalogue admits the complete outbox rail to the release set.
Catalogue admission is distinct from npm publication; reviewed release preparation
and the protected release workflow still govern its first published minor set.

The current [checker](../../packages/core/src/readiness/index.ts) supports
selected modules within one artifact while preserving its package name, version
and kind. A loader declares the selected module inventory; each module has one
contribution and explicit entry dependencies. Routes, ports and schedules use
the package/module namespace and actual function identity. Legacy whole-package
contributions remain valid without module selection.

[Reference identity admission](../../server/runtime/auth/referenceIdentity.ts)
selects identity with `bff`, `data`, `kernel` and `http`, supplies the bundle's
complete required-schema inventory, and combines that report with asynchronous
email-trust readiness. Unknown or unsatisfied candidates cannot start listening.
It does not aggregate the outbox helper's legacy whole-platform placeholder.
UI admission still needs its own artifact role and consumer proof.

- **The factory.** A rail or capability exposes a factory taking ports and options. It returns
  a contribution, `{ handlers, schedules, routes, manifest }`; a field that does not apply is
  empty.
- **Ports.** Business ports are required in the factory's type. Infrastructure ports (clock,
  logger) have defaults.
- **The manifest** declares:
  - the events the package handles and emits;
  - its schedules, routes and required ports;
  - its `requiredSchema`;
  - the environment variables it reads.
- **Schedules.** A schedule's `run` takes the job lease. A disabled job ends as `disabled`.
  `run` returns `{ outcome, detail }`, and mapping that result to HTTP is the application's job.
- **The readiness check** runs before a new version takes traffic and reports every failure at
  once, with a stable `OPENLUP_E_*` code, the package, the subject and a fix. It covers:
  - unwired ports;
  - unhandled event types;
  - unbound schedules;
  - a schema behind the package;
  - a mixed package set;
  - missing environment variables.

  A failing check never stops a version that is already serving.

### Versions and schema

- **One coherent set.** Follow [package releases](../../.github/VERSIONING_AND_EOL.md#package-releases)
  for versions and tags, and the [stability policy](../../packages/core/docs/guide/reference/stability.md#public-api)
  for compatible evolution.

- **Pins.** Each package pins the others exactly. An application moves every `@openlup/*`
  package together, after reading each changelog's `Migration:` blocks.
- **Schema in the tarball.** A package that owns schema ships its SQL in its tarball from its
  first release, for the application's own migration chain to apply. It never applies SQL itself.
  Shipped SQL follows the [schema compatibility policy](../../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility). The
  [migration owner](../../packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue)
  distinguishes source history, tarball projection and an existing store.
- **Readiness adaptation release.** A public readiness API or behaviour change
  needs the next minor set, chosen against the actual registry. Merging the readiness adaptation does
  not require an immediate separate release: prefer one compatible set with
  completed identity, proving intermediate work with built workspace candidates
  and real tarballs in disposable consumers. A separate earlier set needs a
  real npm consumer and its own release authorization and protected approval.

### Agent guidance for applications

- **This repository's agent guide is for contributors.** The root
  [`AGENTS.md`](../../AGENTS.md) governs work on this monorepo only.
- **Each package carries its own `AGENTS.md`.** It states the package's kind, the maturity of each
  subpath, one wiring example and the rules for using it from an application.
  It describes that installed version's contract, not host policy, tool permissions
  or authority for an external write. Installing it activates no application control.
- **Applications start from the [adopter kit](adopter-kit/README.md).** It holds an agent-guide
  template, a dependency-update template that moves every `@openlup/*` package together, and an
  agent-tool permission template that refuses file-edit tools under `node_modules/`. The template files use
  names no agent tool loads, so they never govern work in this repository.

## Compatibility posture

Moved to [Versioning and stability](../../packages/core/docs/guide/reference/stability.md#version-numbers).

The [generated maturity reference](../../packages/core/docs/guide/reference/maturity.md)
identifies the stable subpaths. Installation support follows the
[install policy](../../.github/INSTALL_SUPPORT_POLICY.md); a source recipe alone
does not establish support.

## Communications capability import

M04 P1 adds `communications` within the platform rail, with isolated type-only
`communications/contracts`. Its actual value edges are `data` (receipt lane)
and `identity` (Auth verification URL); the Node handler shapes use a type edge
to `http`. The host supplies renderer, protocol observation and shared control policy. Concrete mail
transport, credentials, callback mapping and polling reads stay in reference
adapters. Neutral observation/polling engines are reached through the existing
domain entry points, using injected lookup, atomic apply and telemetry ports.
They own sequencing and counters, while the database convergence RPC owns durable
replay, chronology and suppression; no second writer or subscription mutation is
introduced. No reference alias or provider SDK is imported by this capability.
The contribution describes explicit host selections and never mounts a second
executor. Browser preview values remain reference-owned. See the
[M04 scope](plans/oss-m04-communications-triggers.md).

### Captured delivery and protocol observations

This offline provider wiring recipe is kept here, outside the npm package; the
package README carries the marketing and ecommerce event recipes. Save the block
as a `.mts` file in the application root and run it with Node 24. It uses the
installed package exports, synthetic data and injected HTTP only.

The capture records the envelope locally. The selected protocol adapter uses a
fake HTTP endpoint so the same example can check egress routing, signed callbacks
and read-only reconciliation without sending a real message.

```ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createInMemoryEmailTransport, guardEmailTransport } from "@openlup/platform/communications";
import { createResendTransport, createResendWebhookHandler, runResendDeliveryReconciliation } from "@openlup/platform/communications/resend";

const message = { from: "sender@example.invalid", to: "reader@example.invalid",
  subject: "Local notice", html: "<p>Local notice</p>", idempotencyKey: "notice:1" };
const capture = createInMemoryEmailTransport();
assert.equal((await guardEmailTransport(capture).send(message)).outcome.ok, true);
assert.deepEqual(capture.sent, [message]);

const methods: string[] = [];
const fakeHttp: typeof fetch = async (_url, init) => {
  methods.push(init?.method ?? "GET");
  return Response.json({ id: "message-1", last_event: "delivered", to: ["sink@example.invalid"] });
};
const sender = createResendTransport({
  environmentTagName: "host_env", fetch: fakeHttp,
  policy: intendedRecipient => ({ mode: "sandbox_sink", reason: "local_example",
    intendedRecipient, recipient: "sink@example.invalid",
    credential: "synthetic-not-a-real-key", environmentTag: "non_production" }),
});
assert.equal((await sender.send(message)).outcome.resendId, "message-1");

const observations: string[] = [];
const webhookSecret = "synthetic-not-an-endpoint-secret";
const webhook = createResendWebhookHandler({
  webhookSecret, environmentTagName: "host_env", now: () => 1000,
  port: { findSend: async () => ({ id: "send-1" }),
    applyObservation: async value => { observations.push(value.eventType); },
    recordAttempt: async () => {} },
});
const rawBody = JSON.stringify({ type: "email.delivered",
  data: { email_id: "message-1", tags: { host_env: "non_production" } } });
const signature = createHmac("sha256", webhookSecret)
  .update("hook-1.1000." + rawBody).digest("base64");
assert.equal((await webhook({ rawBody, headers: { webhookId: "hook-1",
  timestamp: "1000", signature: "v1," + signature } })).status, 200);
assert.equal((await webhook({ rawBody, headers: {} })).status, 401);

const result = await runResendDeliveryReconciliation({
  apiKey: "synthetic-not-a-real-key", fetch: fakeHttp,
  now: new Date(1000000).toISOString(), graceMinutes: 1, limit: 1,
  port: { findFrozenSends: async () => [{ id: "send-1", messageId: "message-1" }],
    recordPollAttempt: async () => {}, recordSendNotFound: async () => ({ abandoned: false }),
    applyPolledEvent: async value => { observations.push(value.eventType); } },
});
assert.equal(result.reconciled, 1);
assert.deepEqual(methods, ["POST", "GET"]);
assert.deepEqual(observations, ["email.delivered", "email.delivered"]);
console.log({ envelope: capture.sent[0], methods, observations });
```

For a real host, replace the fake endpoint with the selected transport, inject
the actual credential/routing policy and deadline, and bind the callback's
original bytes and headers. Supply a durable observation store and schedule the
GET-only reconciler. Its atomic writer must converge replayed observations.
Transport acceptance, capture and the synthetic delivered event above are
different facts; this example does not qualify a provider account.

For native PostgreSQL storage, the public communications entry exposes
`createPostgresDeliveryReconciliationPort`. Install the complete SQL chain,
construct it with the selected connection and binding, and call
`registerNetworkTarget` only after observed network acceptance with a real
message ID. Capture is not network evidence. Its `findByMessageId` and atomic
`applyObservation` compose the callback; its reconciliation methods retain
poll attempts and not-found state. Translate the closed protocol event names
(`email.sent`, `email.delivery_delayed`, `email.delivered`, `email.failed`,
`email.bounced`, `email.complained`) to native observation kinds (`sent`,
`delayed`, `delivered`, `failed`, `bounced`, `complained`) explicitly. Keep
callback observation keys stable, supply the host's attempt-observation policy,
and close the store when the owning host shuts down. Both paths write the same
observation ledger; neither initiates a replacement send.

## Fulfillment contracts

Adapter authors can use the testing subpath `@openlup/platform/fulfillment/testing`
entry to [certify a fulfilment adapter offline](../../packages/core/docs/guide/how-to/build/fulfillment.md#certify-a-fulfilment-adapter-offline).
The kit certifies adapter behaviour against honestly built data fixtures; deliberate
accessor, proxy or intrinsic manipulation to defeat the caller's own certification
is outside its threat model. Snapshots, closed schemas and captured intrinsics
reduce accidental misuse; they are not an attestation. Full mode validates copied
capabilities, fixtures and certification data before invoking an adapter. Missing,
malformed or contradictory fixtures and contract-violating adapter results refuse.
Descriptor and buffer checks mitigate accidental proxy, accessor, hidden-field and
shared-memory misuse. Results are copied before
classification; only the runner's invocation ledger grants coverage. Methods,
I/O counters, projection callbacks and optional host-store probes are captured
once and invoked through a captured intrinsic. Native promise checks and captured
`then` handling mitigate accidental thenable and constructor/species redirection. Callback
and store results, including thrown failures, are copied before use. Supported
certifiable capabilities require executed contract-positive success and typed
failure witnesses, with matching kinds and deep strict equality to independent
fixture expectations. Scenario indices are integers, in range and distinct;
status tuples execute in declared order. Baseline mode remains the
default and grants no full-coverage claim.

The selection probe calls `prepare` with `selection.providerRef: null`. It expects
`{ kind: 'refused', refusal: { reason: 'selection_required', phase: 'selection',
retryable: false } }` with zero I/O. An adapter must refuse missing selection
locally before contacting its provider. A conformance failure names that input,
expected refusal and repair; it does not request a live provider configuration.

Executed refusal probes cover non-PDF formats, label create/void, provider-side
cancel, independent split, provider-owned reservations, snapshot-only movements
and pickup-point/locker execution, each with unchanged provider-call counts.
Callable unsupported adapter operations also need explicit refusal witnesses.
Label probes invoke adapter methods; named native limits invoke platform code.
The runner executes the real snapshot-only stock worker using its own isolated
provider/store. Scripted fault evidence comes from the fake's private log via an
authenticated read-only handle. Enqueue copies and validates each closed outcome
envelope once; injected transports construct responses from captured data.
Paging uses the readback capability guard, including every nested absence and
observation row; replay and preparation use their operation's capability guard.
Each claimed submission requires exactly one
provider call. Missing or malformed applicable fixtures fail qualification.

The closed port-less list contains only `courierPickup`. Unsupported is recorded
as `{ capability: "courierPickup", declared: "unsupported", probe: "no_port" }`
without execution because the contract exposes no provider-reaching path.
Supported fails with `capability_not_certifiable`; supported provider cancellation
also refuses because its platform path cannot witness success. A contract test
pins the port-less list. Pickup-point support needs adapter success/failure
witnesses in addition to the native refusal probe. Only the captured adapter's
factory brand, bound to its deeply frozen dispatch port and exact invoked methods,
permits the derived `dispatch-only` profile, with no other
capability certification. Evidence includes mode, profile, a capability digest,
the sanitized ledger and port-less declarations. Offline evidence does not
establish database locking, durable deduplication, cancellation races, replacement
transactions or delivery alignment.

The fulfillment entry also exports its existing `parseOutboxPayload` helper.
K4 reference email bindings reuse that same parser through the host runtime;
paid handoff retains the identical schema parsing, issue paths and 300-character
reason truncation. Its paid-handoff descriptor is also exported and rebound by
commerce, retaining one event-type/timeout definition. These exports add no
dispatch behavior or worker registration.

Pure fulfillment presentation lives at the existing `@openlup/core/fulfillment`
subpath: the status canon, actual-evidence tracking progress, current-parcel
selection/attribution and parsers narrowed to the canonical status union. Its
[local sources](../../packages/core/src/fulfillment/index.ts) have no I/O or platform
dependency. Generic core fact types retain their names; narrowed aliases use the
`Canonical` prefix. Platform fulfillment retains its existing-package subpaths:
`@openlup/platform/fulfillment`, `/fulfillment/contracts` and the opt-in
`/fulfillment/omnipack` example. `@openlup/platform/fulfillment` keeps compatibility
re-exports of the core presentation, and `/fulfillment/contracts` re-exports the
shared status and progress types. The type-only contracts entry has no runtime or
server edge; its dependencies are core fact, status, progress, payment-status and
subscription-status types. No topology trigger requires another package or
dependency. Platform owns the server orchestration and selects only injected
capability profiles. Provider,
carrier and service remain independent; empty provider selection refuses, and
potential support never enables a dormant route. Dispatch adapter credentials stay transient at the host boundary; dispatch
contracts carry typed facts, references and actual-command fingerprints. Native
operator shipment commands separately retain label URLs and raw provider inputs
as durable operator-only evidence. Label URLs can appear in operator operation
payloads; full requests stay in private receipts under host retention policy.
These records are not customer-facing tracking facts. Reference status-map, normalized-fact and current-parcel facades delegate to
`@openlup/core/fulfillment`; the shared status facade and generated JSON carry
only the neutral core map. Adapter-owned dictionaries retain provider translation. Account order UI imports progress values and types directly from core.
Browser graphs declare only core fulfillment modules and exclude platform
fulfillment, the reference preparation binding and the account order screens.
The order-management status ladder/queue pair remains host-owned.

The optional capability declarations separate provider behavior from warehouse role:

| Declaration | Default and native admission |
| --- | --- |
| `intakeMode` | Omitted or `webhook` records `push`; `polling` records `poll`. The native binding passes the selected descriptor to its dispatch store. |
| `inventory` | Omitted means local reservations and `finished_picking` consumption. Provider ownership refuses `provider_reservations_unsupported`; another consumption policy refuses `stock_consumption_policy_unsupported`. |
| `stockMovements` | Omitted retains movement reads. Pass explicit `false` to the stock worker for snapshots with a separate `stock_movements_unsupported` diagnostic. No movement writes are added. |
| `independentSplits` | Independent allocations refuse `independent_split_unsupported`; multiple tracking references still describe one commitment. |
| `transportSelection` | Omitted retains the warehouse carrier/service requirement. Explicit `provider` admits null native parcel carrier/service; explicit `merchant` requires both for every role. Saved customer preferences still require strings. |
| `labelFormats` | Omitted declares `application/pdf`. Other MIME declarations or requests refuse `label_format_unsupported`; the PDF document return type is unchanged. |

`readFulfillmentCapabilities(profiles, selection, request?)` also accepts native
execution probes. `request.operation` values `pickupPointDelivery`, `labelCreate`,
`labelVoid`, `cancel` and `reservations` return the named limits in the
[reader limits](../../packages/core/docs/guide/reference/limits.md#fulfillment-execution-limits).
`independentSplit` probes the split refusal; `labelRead` with `request.format`
probes the PDF boundary. Existing adapter operation flags are reused: pickup-point
support declares selection data, not standalone booking. These probes do not call
an adapter or replace its existing refusal results. Selection/activation/readiness
checks run first; unsupported inventory declarations refuse before host readiness,
store access, candidate listing or provider I/O.

Dispatch acceptance may include neutral `receiptKey` alongside required legacy
`labelKey`; both must be byte-equal. Legacy acceptance bytes remain unchanged when
the alias is omitted. Observation status may include `code`/`detailCode` alongside
legacy `primary`/`subStatus`; neutral event kinds `shipment.preparing`,
`shipment.packed`, `shipment.in_transit` and `shipment.delivered` are also accepted.
Adapters retain occurrence identity and event keys; aliases never rewrite receipts.
Provider payload translation stays in adapter-owned code.

Adopters may supply the optional local, opaque, shadow-only command fingerprint through `runFulfillmentDispatchWorker.shadowCommandFingerprint` (validated as lowercase 64-hex) and read the optional `submissionAttempted` / `responseBodyRead` dispatch facts, while the package's D6 classification remains the default.

The deeply frozen, readonly default-off descriptor remains unselected and unready
after host construction. Numeric HTTP settings refuse invalid values at construction.
Every fetch refuses redirects so a 307/308 cannot repeat a POST body.
The opt-in `@openlup/platform/fulfillment/omnipack` example composes the contributed
transport/codecs with the frozen ports. Its host supplies HTTP, per-call secrets,
product metadata and explicit selection/readiness. Preparation computes canonical
bytes and closed fingerprint/contact/selection evidence without retaining state.
Equal-valued request/evidence copies work without JavaScript object identity.
Dispatch validates evidence and request values before host callbacks; malformed
or inconsistent evidence refuses before credentials or HTTP. The single
per-instance submission record is keyed by command fingerprint and bound to the
submitted evidence key and canonical SHA-256 command digest. Matching evidence
and command values join or replay its result without callbacks or I/O; either
mismatch refuses `not_dispatchable / dispatch / retryable:false`. Only the hash
of command-bearing request values is retained; codec-omitted descriptions remain
irrelevant. For a new fingerprint, dispatch reserves the entry, resolves host
metadata again and rebuilds through the same path as prepare. Drift releases the
reservation and refuses before credentials or provider I/O; matching evidence
permits POST without prior local preparation. Host callbacks must return the same
values for the same request across preparation and dispatch.
The positive integer `maxRetainedSubmissions` (default 10,000) bounds completed
submission retention with oldest-first eviction by admission order, without
evicting in-flight entries or refusing new fingerprints for capacity. In-flight
overflow is trimmed on each completion; retained replay does not refresh age.
Eviction is equivalent to restart for that fingerprint: dispatch rebuilds and
may POST again when evidence still matches. M08's durable claim/begin/attempt/
finalize ledger remains the double-dispatch guard. Provider idempotency is not
established by the donor evidence. See the [example contract](CANONICAL_CONTRACTS.md#opt-in-fulfillment-example)
for resolution consistency and refusal phases.
Proven pre-submission failures and definitive HTTP rejections are
non-submissions when the rejection body is readable. At the reference-adapter
boundary, an unreadable rejection body becomes network uncertainty; successful statuses
without a readable acknowledgement and ambiguous POSTs stay unknown without retry. Accepted provider
proof keys are opaque and deterministic; host keys remain worker-owned. Configured
product paths cannot change the HTTPS origin or carry credentials. Observations
authenticate before parsing and reject malformed explicit event kinds. Nullable
occurrence is preserved; readback needs explicit complete single-page totals before
a unique positive match, and incomplete or empty collections remain unknown.
Label create/void and cancellation are unsupported; label reads remain host-owned.
The frozen label port returns unsupported refusals without I/O for all its methods.
Sync projects collection identity and closed data, with product writes only on
explicit invocation. Sync exceptions are safe Errors with typed refusal fields;
provider failures retain bounded diagnostics for host failure mapping. Product
reads preserve donor pack evidence and admit nonblank SKUs through encoded paths,
with deduplicated reads and visible per-SKU failures for unrepresentable segments;
see the example contract for exact admission and counter semantics. No route, schedule or default binding is installed. Root
reference implementations remain unchanged. See the [example contract](CANONICAL_CONTRACTS.md#opt-in-fulfillment-example)
and [A3 ledger](plans/oss-a3-fulfillment-adapter.md). The example passes M08's
offline runner with injected HTTP, synthetic sensitive-value plants and explicit
unsupported refusals. Its [conformance witness](../../packages/platform/test/fulfillment/omnipack/conformance.test.ts)
also runs the real dispatch worker against a begun/recorded host ledger after
adapter restart and completed-record eviction, requiring zero provider calls.
These fixtures establish neither provider-account readiness nor durable store
atomicity; account readbacks remain owner acts.

The [dispatch port](../../packages/platform/src/fulfillment/contracts/dispatch.ts)
prepares the actual provider command without submitting it, returns its fingerprint
and sanitized evidence, and keeps command bytes transient inside the adapter.
Feed that evidence to store claim and its fingerprint to begin before dispatch;
dispatch sends exactly the prepared command identified by the same evidence.
A contact_stale remap rebuilds the request and requires a new prepare, claim and
begin. Selection failures retain their exact reasons; a non-dispatchable request
refuses as not_dispatchable. Absent/mismatched command preparation refuses with
reason not_dispatchable, phase dispatch, retryable false, before I/O.
FulfillmentStorePort.prepare checks contact readiness/withholding;
FulfillmentDispatchPort.prepare builds the transient command and its evidence.
Unknown external outcomes require readback rather
than blind submission; accepted evidence can repair a lost local acknowledgement.

runFulfillmentDispatchWorker keeps one contact remap across claim and begin.
A correctable draft re-claim atomically refreshes fingerprint and evidence, then
reads the authoritative row. Approved amendment G14 records the mapped provider
attempt at that point, before shadow exit, unsafe-state refusal or begin. Its
host-supplied opaque key preserves initial/remap identities; only allowlisted
prepared evidence, mode/status and references persist. Same-key replay writes no
second attempt. For an unchanged stage/live fingerprint, contact revision and selection,
replay preserves the stored evidence JSON, including legacy five-field evidence;
new transcript/mapping metadata alone never consumes the native remap allowance.
Unknown/submitting/failed states never automatically POST;
accepted proof repairs a lost local ACK without a provider call. Only a
post-dispatch ACK failure triggers readback and an attempt to finalize accepted
proof as uncertain with its external reference retained when acceptance is not
already committed. Loop-start and concurrent-begin recovery ACK failures reach
the outer catch without that rescue.
Main and repair ACKs use identical host acceptance keys, ignoring adapter-provided
key fields so a committed ACK replays after a lost response. Mapped evidence now
retains item count, SKU/quantity/lot/expiry, delivery kind and pickup-point reference,
the contact revision and provider/carrier/service selection, and worker source,
mode and shadow flag. Durable dispatch transcripts/receipts, observation and provider-status evidence,
reconciliation quarantine evidence, and worker diagnostics share one counted
string sanitizer at their output projections. Provider-derived strings must
match the existing opaque-ID rule `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` or an
explicit adopter codec; refused values become null (required references use
`redacted`; refused tracking numbers drop the entire reference) and increment
`redactedFieldCount` in the existing evidence or
diagnostic envelope. Each field is counted once using its admission codec;
counts survive repeated native projection. Host-owned acceptance/attempt/label
and event keys, fingerprints and identities built from admitted parts pass through
unchanged. Timestamps use RFC3339 validation, preserving identity-bearing bytes,
and never use the token sanitizer. Expiry additionally
requires a real `YYYY-MM-DD` calendar date. Under the strict default, provider
tracking URLs require query-free, credential-free HTTPS and the adopter's approval at each projection
that retains them, including reconciliation tracking
codecs and native observation-store options; omission redacts the URL. Host-built
tracking URLs pass unchanged, including query strings. Forward the
same `approveReference` and `trackingUrl` codecs through ingress/native-store
`observationCodecs`, conformance-subject `observationCodecs`, and reconciliation
`trackingCodecs` when using wider references or approved query data. The optional
`trackingUrl` codec overrides the query/fragment default; HTTPS, no credentials
and host approval still apply. These use the same sink sanitizer and URL policy. Occurrence
identity hashes original provider status/subStatus bytes, so redaction cannot
collapse distinct occurrences. Arbitrary properties, contact fields, raw JSON,
credentials and signed URLs are omitted. The
[exhaustive field sweep](../../packages/platform/test/fulfillment/omnipack/dispatchReconciliationParity.test.ts)
and the [observation ingress sweep](../../packages/platform/test/fulfillment/omnipack/observationIngressParity.test.ts)
feed five sensitive-value shapes through every provider string input and capture
native write arguments, evidence callbacks, transcripts, checkpoints and diagnostics,
including provider exceptions and accepted-ACK recovery. The native mocks check
whole-receipt equality on replay and timestamp types at observation ingestion.
Donor colon keys retain original occurrence bytes, including minute-precision
timezone offsets admitted by the occurrence codec; the sink does not revalidate
or hash these keys.
The command fingerprint still commits to the transient
provider command bytes. Shadow instead builds a local command identity from the
host candidate; it requires neither a provider port nor provider preparation or
credentials. Legacy `0.22.0` native shadow drafts/attempts do not replay under that
new identity; complete or abandon them before upgrading (see the package
[migration note](../../packages/platform/CHANGELOG-HISTORY.md#0230)). Host readiness
and selected capability checks still apply.

Dispatch results retain neutral typed error code, HTTP status, retryability and
ambiguity. Local failures retain a machine cause/SQLSTATE under their stage;
unstructured exception prose is omitted. Redirect refusal remains conservative
and names `redirect_refused`; an unreadable rejection body becomes network
uncertainty at the reference-adapter boundary, including HTTP 400.
After acceptance, failed ACK finalization retains `dispatch_acceptance_write_failed`,
a safe ACK cause and the external reference with ambiguity. Recovery ACK metadata
names the persisted external-reference proof and `noProviderPost`. The native
store reads back the original acceptance JSON so a created ACK replays exactly,
including recovery metadata. Native accepted-result JSON persists this evidence;
the selected dispatch composition also retains closed neutral failed/uncertain
outcomes. Historical outcomes remain NULL; raw provider prose is not persisted.
The separate createFulfillmentCommandLedger protocol delegates atomic fenced
operations to a durable store; it does not keep lease/retry state locally. The
host supplies keys, actual-command fingerprints, candidate selection, paid truth
and inventory authority. After payload validation, unless an enabled risk gate
returns early, the paid outbox handler awaits its injected fulfillment call before returning an
outcome. Risk `review`/`block` returns `processed` without calling fulfillment;
fulfillment `completed`, `skipped` and `manual_review` also return `processed`
and settle the event. Settlement therefore does not always mean fulfillment
completed. Recovery classifies missing/stale/uncertain
work for local requeue, waiting or operator review, without dispatching it.
The donor OrderPaidFulfillmentPort in paidHandoffPorts.ts retains the handler's
outcome ladder; later host composition bridges it to FulfillmentPaidHandoffPort,
with native obligation/acknowledgement persistence supplied by
`createPostgresPaidFulfillmentHandoffStore`. Native stores bind the callable
ports to PostgreSQL; host composition still owns handler integration.

[Labels](../../packages/platform/src/fulfillment/contracts/label.ts) separate durable
object pointers from transient signed downloads. Missing PDF is not missing parcel;
proceedable cleanup is not confirmed deletion. Observations authenticate untouched
bytes before parsing and separate event identity/first receipt from core fact
fingerprints/nullable occurrence. Token authentication alone proves no signed
freshness. Readback distinguishes found, exact scoped absence with proof, unknown
and unsupported; empty pages and missing local records prove no external absence.
Sync retains collection identity, nullable source revisions, sanitized continuation,
movements, lots, expiry, replay and conflicts. Inventory reservations/availability
and catalog facts retain their existing owners. Host storage label reads remain
independent of provider support; capability selection performs no I/O.

Ingress returns a typed `FulfillmentIngressResult` with a receipt ID, replay and
tracking counters, and counted admission diagnostics. `fulfillmentIngressHttpResult`
projects safe HTTP status/message classes for a host to apply: accepted outcomes
map to 200, untrusted to 403, disabled/not-ready or retryable refusals to 503,
and other refused input to 400. It installs no HTTP route. The host may return its
own durable `receiptId` from `recordObservation`; otherwise the durable event key
is the receipt identity. Supplied invalid timestamps (including non-string and
empty values) refuse before lossy mapping or persistence and increment
`counts.invalidTimestamps` with `diagnostics.invalidTimestamp`; absent/null
occurrence remains unknown and is not counted. Rejected correlation fields refuse
the event with `counts.rejectedCorrelationRefs` and a matching diagnostic, without
returning the rejected values. Rejected tracking
numbers and URLs are counted in both the observation admission diagnostics and
ingress result. A superseded conflict persists and returns `supersededCause`, a
safe machine identity supplied by the host classifier or the typed error's reason;
unsafe or absent causes become `fulfillment_state_conflict`.

The example webhook uses the contributed colon event key, retaining original
occurrence bytes rather than normalized timestamp bytes. Fact IDs remain hashes
and fact fulfillment references retain core opaque-ID validation. By default,
correlation, tracking numbers and service references require the prior opaque-ID
shape: 1–128 ASCII letters/digits or `._:-`, starting with a letter/digit.
The optional `observationCodecs.approveReference(value)` is a pure allowlist on
original references. An adopter can explicitly admit incumbent slash/space shapes,
for example by matching a known identifier grammar plus the default opaque grammar
and returning false otherwise. Admitted values are trimmed for correlation and
tracking; the event key preserves original admitted reference bytes. Even with the
allowlist, blank/overlong values, controls, email addresses and URLs are refused.
Rejected tracking-number entries and every supplied service/URL spelling are
counted before extraction or first-wins deduplication, including malformed values
and discarded duplicates. Rejected service references are omitted and counted as
rejected tracking references. Service admission precedes carrier derivation: a
refused service suppresses its derived carrier even if the prefix looks opaque.
The durable sink independently suppresses a carrier paired with a refused service.
The adopter owns the privacy of its widened grammar; allowing arbitrary prose
would permit contact/credential text into durable keys and fields. Correlation
cannot silently place refused text into the event key. Generic ingress composes no vendor
keys: the host must preserve its existing status/tracking/stock/handoff key builders
and durable receipt namespace when switching from the donor. This compatibility
does not cover native 0.22.0 digest receipts/effects or superseded outcomes: retries
can repeat tracking or fail with `fulfillment_observation_outcome_conflict`.
Drain in-flight observation retries before upgrading; see the
[0.23.0 migration note](../../packages/platform/CHANGELOG-HISTORY.md#0230).

The adapter's optional `observationCodecs.normalizeCarrier({ carrierRef, serviceRef })`
returns the normalized carrier kind stored in `carrierRef` and passed to effects as
`carrierKind`. Its default uses the contributed service-derived lowercase carrier
prefix, or null without a service-derived kind. Donor deduplication drops raw
carrier codes; there is no raw-carrier fallback. A refused service cannot reach this derivation or
the carrier codec. `observationCodecs.trackingUrl(url)` may retain
adopter-required query parameters; HTTPS, no credentials and `approveTrackingUrl`
still apply to its output. Without that codec the default also rejects query and
fragment components. For example, configure approval for an exact tracking origin
and a codec that returns the URL only when every query key is in the adopter's
allowlist, returning null otherwise. The host owns that policy and retention of
any permitted query data. No adopter dictionary is embedded in generic code.

Strict occurrence validation is local to the webhook ingress pre-check, where
invalid supplied timestamps are refused and counted. Compact offsets such as
`+0200`, minute precision and timestamps without a zone retain base acceptance;
original bytes still identify the webhook. The shared timestamp parser remains
unchanged from PR2 for reconciliation, `createdAt` and stock movements.
With Zod 4.6.6, the ingress explicitly admits minute precision as well as the
default seconds/fractions precision. Both branches enforce calendar validity;
compact offsets are expanded only in the validation copy, never in receipt-key
input. The existing replay witness and invalid-calendar cases protect that
compatibility boundary when the validation dependency changes.

O3 deliberately retains a typed fact and an opaque raw-event pointer. The host
must retain the referenced evidence under its own access and retention policy;
the pointer/digest alone does not store the raw event. Invoice callbacks remain
host composition, including any intended fail-soft production wrapper. Ingress
keeps stock → handoff → tracking → invoice awaited and fail-stop, delivered-first
suppression and first-wins tracking deduplication. It calls no replacement delivery
confirmation or subscription alignment operation.

The operator lifecycle handlers preserve the host's mutation schemas and response
receipts. Every mutation callback requires the authorized actor and idempotency
key; the host must bind both into its replay fingerprint and commit all effects
and the response receipt atomically. The native shipment binding durably stores the first accepted label/tracking
request in its private operator receipt, including label URLs, raw provider
payloads and raw tracking events. Replay preserves the original evidence.
The label URL also remains in the operation payload returned by the
operator/service commerce read. These potentially sensitive values are not
redacted customer facts. The read factory does not authenticate: hosts must
keep it behind operator authorization and must not expose its payload through
customer routes. Customer order history excludes operation payloads.
There is no automatic expiry or purge of these records; expiring a signed URL
does not erase its stored value. Hosts govern authorized retention and cleanup
of operations, private receipts and their backup/transfer copies. Replacement creation remains a host-owned
transaction: it checks paid state, current parcel, contact, blocking holds and
stock reservations, releases only fulfillment-exception holds and creates the
successor with its predecessor and sequence. Requesting or replaying a replacement
neither dispatches it nor attests arrival. The port has no confirmation operation.

The customer delay projection accepts current host rows and the subscription's
current next-cycle schedule. A missing map entry means no current customer case.
Only protected cases and aligned cases whose aligned schedule still equals that
schedule are exposed; advanced aligned history and manual-review cases remain
hidden. Manual review never implies protection. The projection changes no control
mode, schedule or delivery fact. The current-parcel helpers select the highest
sequence, then identifier descending, and retain unattributed companion rows.

The [commerce read models](../../packages/platform/src/fulfillment/commerceFulfillmentReadModel.ts)
assemble host-provided lines, address snapshots, operations, reservations, active
tracking references, holds and cycle statuses. Payment status is already projected
by the payments owner and passes through unchanged; eligibility is delegated to
the existing host commerce policy. Missing required list context fails rather
than inventing an order or payment. Snapshot projection retains only the declared
address fields. The [overview handler](../../packages/platform/src/fulfillment/shipmentsOverviewHandler.ts)
checks method, authorization and filter before its host read, then validates the
response with a required host-supplied schema. Bucket rows remain opaque to the
package; the host schema retains private-row validation. The host owns privacy
and date-filter semantics; native shipment counts cannot replace its buckets.

[fulfillmentProgressPresentation](../../packages/platform/src/fulfillment/trackingProgress.ts)
accepts the host's resolved customer step, order status, optional nullable payment
and fulfillment statuses, optional customer step and timeline event types. Only recorded
physical milestones complete, capped at that step; later progress does not imply
earlier milestones or payment. Paid completion requires the existing succeeded
or historical paid account payment spelling. Terminal, draft, expired and off-track
orders have no progress spine. OrdersScreen uses this projection with its existing
labels, step resolution and payment recovery controls.

### Native commerce read projection

Native parcel preparation also captures a private contact and delivery selection
in `fulfillment_parcel_contacts`, separate from dispatch evidence. Its allowlist
contains the contact version/source/revision, recipient name/email/phone,
destination address and instructions, provider/carrier/service selection and
pickup-point identity/provider/name/address, including the selection's provider
reference. It stores no credentials, raw commands or extra host fields.
Ordinary preparation reuses the first captured or legacy-inferred contact and
selection even while the dispatch reference is draft and profile defaults change.
Equal capture repeats report replay without changing the capture time. Existing
explicit host edits retain their dispatch-context revision and withholding
contract; they do not correct the private snapshot. Contact correction is a
separate operation outside this capability. Legacy resolution
rejects canonical override markers, validates the destination and freezes its
bounded inference atomically. Erased and present-invalid contacts never fall
back to the customer profile. The [privacy contributor](../../packages/core/docs/guide/concepts/personal-data.md#personal-data-coverage)
and finite retained-store transfer own export, erasure and transport. These
private fields add nothing to the commerce projection below.

`createPostgresFulfillmentProviderIntake` composes the existing generic ingress
and reconciliation workers with native observation, dispatch ACK, shipment
commands and job-run ledger. Each SQL call commits before provider or accounting
I/O. The reference adapter owns status-occurrence and recovery translation into
closed neutral facts. The native store never interprets provider status tokens
or replacement-number conventions. Recorded associations own correlation. Provider identity has precedence; merchant fallback selects the newest recorded dispatch and repairs acceptance only through ACK. Adapter-owned `orderIdentity` codecs translate outbound numbering. Original occurrence bytes in `intake.occurredAt` remain separate from normalized facts for arrival admission.
Webhook replay restores its first durable envelope; polling effects use each
current page snapshot while status evidence deduplicates by occurrence.
Packing consumes frozen reservations from accepted dispatch commitments without
manufacturing a label. Provider exceptions hold the order without rewriting the
parcel FSM; newer eligible status evidence heals only proven machine scope,
independently of arrival. Verified delivered webhooks without incoming tracking
can record arrival when the native store proves an exact parcel, one existing
provider-bound tracking number and an explicit occurrence time. Operator
commands provide the manual path when that proof is incomplete.
The [recipe](../../packages/core/docs/guide/how-to/build/fulfillment.md#bind-provider-intake-and-reconciliation)
owns channel, checkpoint and accounting composition. Construction registers no
scheduler, changes no unbound fallback and establishes no hosted qualification.

The existing `@openlup/platform/fulfillment/native` entry exposes
`createPostgresFulfillmentCommerceReadPort`. It reads the native shipment spine,
order items, settlement intent, holds, cycle and inventory reservation facts, and
`catalog_skus` for the current names on a renewal order.
The host supplies the existing `FulfillmentCommerceReadPolicy`, authentication,
and a consistent snapshot transaction. An optional shipment destination reader
overrides the default nonmutating SQL view reader. Reuse
`evaluateCommerceFulfillmentEligibility` from the commerce entry; fulfillment
contains no second eligibility implementation.

**Destination reads:** the default reader calls
`commerce_view_shipment_destination(uuid)` through the supplied executor without
creating a binding. An explicitly injected reader wins. The preparation reader
can pin a shipment binding and must not serve side-effect-free operator reads.
Unavailable and owner-mismatch routine errors map to the corresponding
`native_fulfillment_destination_*` refusals; other routine errors propagate unchanged. The explicit
native reader is a reduced projection with the named limits below; it does not
activate a route or change the unsupported-port factory. The existing commerce
eligibility function remains injected, and the host explicitly maps captured
order-mode values instead of the reader choosing application policy.

Selected native dispatch retains a nullable closed `outcome` on dispatch references:
classification, machine code, HTTP status, retryability, uncertainty and available
submission/body-read facts. Provider prose and raw transport payloads stay in the
adapter. Failed or uncertain references are not automatic retry candidates;
accepted proof repairs locally before contact, payment or hold admission. Old
references retain NULL diagnostics. Unsubmitted drafts may refresh across runs
and promote from shadow while preserving parcel/provider identity. Submitted
identity and mode cannot be downgraded. Operator attempts use a separate private
first-write audit table; they confer no command or acceptance proof. Its opaque
request/response/error/metadata may contain personal data; authorized operators
and hosts own retention and access, including connected transfer copies.

### Native parity boundaries
Evidence: historical record, 2026-11-13. Not reader guidance.

| Capability | Native installation boundary | Required host binding |
| --- | --- | --- |
| Replacement creation | Explicit `createPostgresFulfillmentOperatorPort` creates a parcel and fresh counted reservation generation, copying the predecessor’s private contact and destination | Authenticated operator and explicit provider-to-stock-source binding |
| Complete parcel cancellation | The explicit operator port releases exactly the parcel’s recorded reservations; latest provider-confirmed cancellation has its own paid-order transaction | Authenticated operator; provider observations recorded through the native shipment spine |
| Legacy parcel reservations | A parcel created before association capture cancels with `reservations_not_recorded` and released count 0; reservations are not released automatically | The operator corrects stock by hand |
| Legacy paid-order mode | Provider-confirmed paid cancellation refuses with `commerce_fulfillment_provider_cancel_order_mode_unproven` when no mode was recorded | The operator handles cancellation by hand or outside this path; cycle, renewal, activation and email defaults do not supply mode |
| Label, handoff and tracking evidence | `createPostgresFulfillmentShipmentCommandPort` commits each command with server actor, replay evidence and a convertible shipment operation; handoff consumes the frozen parcel set once | Authenticated administrator; configured provider/tracking evidence; accounting wrapper after committed handoff |
| Local creation and operator attempts | `createPostgresFulfillmentCommerceMutationPort` composes strict local creation, first-write operator-attempt audit and existing cancellation | Authenticated operator, selected native port and stock binding; install the complete catalogue |
| Legacy handoff stock | A parcel without a recorded reservation set hands off with `reservationDisposition: "reservations_not_recorded"` and `consumedReservationCount: 0`; parent stock is never reconstructed | The operator corrects stock by hand |
| Historical tracking namespace | A number on another order without recorded provider identity refuses with `tracking_reference_unattributed` and the conflicting order reference. Rarely, the same number at a different carrier produces a false refusal. Same-order reuse records the supplied provider identity; there is no backfill | The operator checks the referenced order through authorized reads and resolves the carrier/reference evidence by hand before retrying |
| Commerce orders list/detail | Select the existing reduced `createPostgresFulfillmentCommerceReadPort`; shipment-scoped totals and explicit/latest parcel detail | Existing eligibility policy, order-mode mapping and authorized executor; no expanded commerce projection |
| Shipments overview | `host_binding_required`; overview requires host-owned overview data unavailable in native shipment rows | Host overview reader; shipment counts cannot substitute for that dataset |
| Customer delivery alignment | `createPostgresCustomerAlignmentRowsReader` selects protected/aligned raw rows by update time for `readFulfillmentDelay` | Authorized subscription IDs and current next-cycle schedules; obsolete aligned history is hidden by the existing mapper |
| Dispatch preparation writer | Selected `nativeDispatch` composes recorded candidates, locked contact preparation and final commerce admission; explicit host preparation remains available | Transaction lane, selected adapter, keys and readiness; disabled and capability refusals precede all worker writes |
| Enforcing delivery alignment | The [host admission decorator](../../server/runtime/subscription/deliveryAlignmentRenewalStore.ts) preserves static terms and captured cases, skips off/no-case admission and obtains one-use schedule receipts before new cycles. Native denials return non-terminal `deferred` results, leaving claims retryable at the same schedule after lease expiry; static refusals remain terminal | `createNativeSubscriptionBinding` already installs the decorator. A host composing a raw store/runner must wrap the store itself; keep an unwrapped path at off or shadow. The host selects and schedules the binding explicitly |

Install the complete native catalogue before selecting the operator port. Its
replacement command retains actor-bound replay matching, the one-undispatched-
replacement queue rule, paid-payment proof and hold admission. It creates fresh
nonexpiring committed reservations counted by the existing ATP rail. Original
consumed stock is unchanged. New original parcels capture their exact item and
reservation associations atomically in the shared opener. Replacement dispatch
preparation uses the copied contact, selection and parcel lines, including after
customer defaults change. Privacy erasure removes each generation's contact
through the existing contributor and makes a later replacement refuse.

Ordinary cancellation releases only recorded parcel IDs; its result includes
`releasedReservationCount` and `reservationDisposition`. Under the parcel lock it
refuses a live direct-dispatch reference, permanent external dispatch evidence,
or an accepted, submitting or uncertain provider command, before releasing stock.
The parcel-status forward also fences later command admission and submission. A provider-confirmed
paid cancellation requires the latest provider observation to say cancelled, an
exception parcel, recorded mode exactly `one_time`, succeeded payment and no
active holds. Other recorded modes retain the ineligible refusal. It cancels the
parent and parcel and releases the parent's remaining reservations. The
`suppressOrderCanceledEmail` marker suppresses the cancelled event, so this path
requests no accounting reversal and performs no refund. An ordinary paid-order
cancellation still emits its existing event; unpaid cancellation emits none.
Refund settlement remains a separate unavailable provider-ingestion boundary.
Neither replacement creation nor cancellation confirms arrival or moves the next
subscription cycle. Replacement dispatch uses the existing preparation, claim and
submission rail under the new parcel identity. Its frozen lines retain optional
lot/expiry fields; the adapter alone derives any provider-facing number from the
parcel sequence. No inventory lot/location workflow is added.

Arrival tracking repairs earlier explicit-zone evidence. The delivery trigger
processes changed non-null timestamps: while protection remains open, the case
retains the earliest recorded arrival and waits for every unsuperseded parcel.
Settlement uses the latest parcel arrival plus cadence with the existing outer
schedule maximum, once. Later repair of a settled case cannot add cadence or
move its aligned schedule earlier.

`createPostgresParcelReservationConsumption` supplies the host stock-effect
callback for exact parcel consumption. It consumes only associated held/committed
rows and retains an idempotent receipt. The finite native-store transfer owns the
association sets, parcel lines, reservation links, operator receipts and provider
status evidence. Contacts remain under their existing private privacy owner.
The OMS control-plane list and detail select only the latest sequence/id parcel;
order filtering, pagination totals and counts retain their existing scope.

`createNativeUnsupportedFulfillmentPorts` returns the single typed
`FULFILLMENT_NATIVE_UNSUPPORTED` refusal for replacement, operator mutations and
customer alignment rows, commerce list/detail and shipments overview. It has no
database executor and performs no partial
write or substitute operation. The refusal is accepted by
[`FulfillmentReplacementPort`](../../packages/platform/src/fulfillment/contracts/replacement.ts),
[`FulfillmentOperatorMutationPort`](../../packages/platform/src/fulfillment/contracts/operator.ts),
[`FulfillmentCustomerAlignmentRowsReader`](../../packages/platform/src/fulfillment/contracts/customerAlignment.ts),
and the [commerce and overview read ports](../../packages/platform/src/fulfillment/contracts/read.ts);
[`readFulfillmentDelay`](../../packages/platform/src/fulfillment/delayReadModel.ts)
propagates it. The commerce and overview handlers return this refusal as
UPSTREAM_UNAVAILABLE with its typed details. Dispatch preparation checks activation,
capability selection/readiness and dispatch support before returning the shared
typed refusal for a missing host binding, all before invoking a worker.
Supplying a host fixture proves that seam's
handler behavior; it does not establish native parity or activate any route.

Commerce list/detail builders and served handlers accept optional `responseSchemas`.
Their default remains the managed schemas, constructed from the unchanged managed
address schema by an internal schema factory. The explicit native
reader uses `nativeFulfillmentCommerceResponseSchemas` from the existing native
entry; its additive order type permits a null saved-address id. The managed order
type and its address validation remain unchanged. Builders also accept an explicit
`hasShippingAddress` fact (an order-id map for lists, a boolean for detail); absent
that option, they retain the saved-address pointer's truthiness. No route is enabled
by these options; an optional injected destination reader overrides the SQL view.

The explicit native commerce reader has these named limits. These limits do not
change the managed reader or enable a separate parcel address display. Reservation
summaries use the unchanged newest-first builder, including for multiple rows;
no quantity-coverage override is applied.

1. **FR01 — Reservation locations:** reservation location id and code are null;
   this native rail does not carry local lots, locations or stock movements.
2. **FR02 — Captured header identity:** shipment ids identify native shipments;
   captured fulfillment client and provider kind are unavailable and remain null.
3. **FR03 — Parcel lines:** lines are native order items in creation order with
   captured order-draft product data; parcel-line identity and parcel-specific
   frozen line data are unavailable, and parcel-line ids are null.
4. **FR04 — Item reservation links:** exact persisted per-item reservation links
   are unavailable to the runtime reader, so line reservation-id arrays are empty.
5. **FR05 — Payment projection:** payment identity and external reference come
   from the settlement intent, whose recorded states do not include the complete
   payment-control lifecycle such as refunds and disputes.
6. **FR06 — Address authority:** a null saved-address id means no saved-address
   record in this store's native model. A resolved shipment destination does not
   establish a captured fulfillment-address snapshot or its saved-address identity.
7. **FR07 — Tracking activity:** newly attributed references follow the selected
   parcel. Historical references without provider identity retain the existing
   newest order-linked fallback. Identifier and provider come from one row, ordered
   by recorded time descending, then stable reference ID descending on ties.
   Same-order reuse records provider identity and
   parcel attribution; displaced facts remain in the private label receipt.
   The native ledger has no separate active/deactivated flag.
8. **FR08 — Operation evidence:** latest operation uses only the shipment ledger
   and retains its operator-only payload, including a stored label URL when
   present. New operator shipment commands record their authenticated actor;
   historical actors stay null. Raw provider payloads and tracking events remain
   in private receipts. This read requires host operator authorization. Required vocabulary conversions do not reconstruct
   unavailable evidence, and unrepresentable types refuse.
9. **FR10 — Order mode:** captured draft mode and cycle identity are supplied to
    the host's mode mapping; legacy rows without captured mode do not prove the
    original stored order-mode value.
10. **FR11 — Orders without shipments:** fulfillment detail returns null when no
    shipment exists and does not provide an order-contact display or fallback.
11. **FR12 — Contact provenance:** the explicit native latest-shipment response
    exposes parcel, order-override, baseline and bounded legacy provenance.
12. **FR13 — Contact revision:** accepted corrections increment once; exact
    command replay returns the original retained result and revision.
13. **FR14 — Contact digest:** PostgreSQL computes the digest from the exact
    resolved JSONB. Corrections fence both revision and digest under locks.
14. **FR15 — Contact comparison:** recorded checkout baseline and effective
    contact remain separate; an unavailable historical baseline stays null.
15. **FR16 — Contact correction scope:** the authorized native OMS correction
    selects the latest parcel, or an order override before creation. Draft references
    without external proof remain editable; submission, terminal status, malformed
    canonical contact and erased contact refuse. Reads perform no capture.
16. **FR17 — Unavailable required facts:** native projection errors fail closed
    when order, payment, destination, line or operation facts cannot be expressed;
    selected rows are never silently omitted from a page.
17. **FR18 — Shipping gate fact:** the native eligibility gate uses successful
    shipment destination resolution instead of a non-null order saved-address
    pointer; a resolved destination can therefore satisfy this gate without a
    saved-address record.

`createPostgresDeliveryContactReadPort` provides the separate order-scoped
resolution before a shipment exists. Older explicit shipment responses and custom destination readers carry no
latest-parcel contact projection. Managed schemas and FR11 remain unchanged.
The [PostgreSQL witness](../../tests/postgres/fulfillmentDeliveryContactCorrection.test.ts)
covers missing historical evidence, retained replay, erasure and correction races.
Operator creation validates the resolved contact, giving a recorded pre-parcel
correction precedence over the original contact. Creation freezes recorded overrides/baselines only; absent canonical contact is
left to the existing explicit preparation/resolution path.
The correction records only `shipping_address_updated`: no provider request,
notification, label acknowledgment or subscription alignment follows it.

`createDeliverySelectionBoundary` consumes normalized adapter options. A valid
dictionary requires an allowlist; an accepted catalogue defaults to its declared
set and an allowlist only narrows it. Injected point sources supply canonical
validation evidence; excluded sources receive no lookup or search call.
Dictionary decoding and point HTTP clients belong to adapters. Checkout options
and saved preferences still require carrier/service strings; provider-selected
transport cannot be substituted with invented values.

The [verified ingress](../../packages/platform/src/fulfillment/verifiedIngress.ts)
and [reconciliation worker](../../packages/platform/src/fulfillment/providerReconciliationWorker.ts)
use approved G17 inline host persistence. Ingress requires recordObservation to
atomically deduplicate eventKey and retain firstReceivedAt, and markProcessed to
be idempotent. Host lifecycle writes must also be idempotent so retries after
interruption create no second durable effect. Reconciliation reads local status,
then ACKs acceptance, then reads latestStatusOccurredAt through separate local
persistence methods. readHandedOverAt runs only for stale/exception invoice
recovery. The native store retains its combined read for existing callers, but
this worker uses the split reads so an unused handover query cannot fail a row.
Non-stale found observations for locally cancelled/exception rows write status
evidence only. Older known occurrences skip status/effects; an on-track row with
handedOverAt can still retry its accounting invoice. Invalid or absent timestamps
remain null; valid timestamps require an explicit zone and calendar/time checks.
Host event keys must distinguish kind/outcome and known occurrence; identical
observations without time carry no invented ordering. Private authentication/parsing, mapping
and key bytes stay with the adapter/host. For correlated ingress, a trimmed
observation or dispatch external reference is required before acceptance, status
evidence, effects or the processed mark; failure leaves the persisted receipt
unprocessed. Stock-contention annotation is a best-effort host write before the
original stock failure is rethrown; recovered-picked receipts remain typed
diagnostics. A classified superseding conflict returns superseded but marks only
processed status; G17 has no dedicated persisted superseded-reason field.
Unknown readback stays row-local: recognized rows still process. Unmapped evidence
projects eventKey and declared correlation fields before host calls; correlated
off-track rows skip acceptance/quarantine, while other rows require an external
reference before acceptance and unknown-status quarantine. Effects retain
stock → handover → tracking → invoice order. Tracking keeps the first trimmed
nonblank number and provider-carrier precedence; normalization/URL codecs stay
injected.

The separate `runFulfillmentReconciliationPage` operation consumes an explicit
observation-page port. It resumes a validated version-1 `reconciliationPagination`
checkpoint with the same page size; invalid or resized checkpoints start at zero.
A traversed full page advances even when individual items fail, while a
short/empty or exhausted page resets to zero. A failed or thrown page read also
resets to zero; an abort after the read but before traversal completes retains
the current page. Mapping refusals stay row-local and preserve page
cardinality; invalid occurrence timestamps normalize to null before mapping.
Recognized siblings still process around row-level unknowns. `providerCalls`
counts each attempted logical page-port read, including failed/exhausted reads;
transport retries are separate. The return value contains result counters, a
200/502 status projection, succeeded/failed ledger status and checkpoint metadata.
The host owns HTTP, cron, ledger writes and checkpoint persistence; no process is
installed. The opt-in example exposes this port as `adapter.reconciliation`,
decodes only its specific exhausted-page 400 into `page_exhausted`, and retains
other read errors as failures. The exact `readback.read` operation still requires
one unique match from an explicitly complete single page and never infers absence.
Reconciliation evidence and occurrence identity retain primary/subStatus tokens,
so distinct packed aliases remain distinct facts while identical rows replay.
Unknown status rows correlate and ACK before quarantine; off-track unknowns stay
benign. Accounting refusals retain safe accounting identifiers and SQLSTATE while
preserving the permanent/transient distinction. The
[parity witness](../../packages/platform/test/fulfillment/omnipack/dispatchReconciliationParity.test.ts)
uses synthetic probe inputs to exercise these boundaries without a provider.

[Stock sync](../../packages/platform/src/fulfillment/providerStockSyncWorker.ts)
uses approved G15 coverageGapSkus on SyncCursor: absent is empty, and only the
preceding succeeded run can confirm a repeated sellable coverage gap. A completed
run writes the sorted current set on success or [] on operational failure; running
cursors preserve the prior set, as does a malformed run with no valid stock rows.
The failed status prevents that retained set from confirming a gap in the next run.
Approved G16 makes readLocalInventoryStock(requestedAt) return
unaggregated lines with skuRef, quantity balances, fulfillable/location/lot status
and expiry. The worker filters and sums at the same captured clock passed to
active-reservation reads; expiry exactly at requestedAt is unusable. The provider
inventory authority remains unchanged. Host compatibility inputs preserve original
run IDs, sentinel, keys and movement-window time zone.

Stock and movement reads can return a rejected row with its input index and the closed
`invalid_sku_ref` reason. The worker counts every rejection, persists it with a
null SKU and a `kind` of `stock` or `movement`, and continues current/snapshot
writes for valid rows. A mixed valid/rejected batch succeeds: alert evaluation,
SKU evidence resolution and stale recovery proceed for valid SKUs, coverage
confirmation is retained, and `lastStockSyncedAt` advances. Success requires a
valid stock row or a genuinely empty stock response. A nonempty stock response
with no valid stock rows finishes malformed and non-retryable even with valid
movements, preserves prior coverage gaps and cannot resolve stale alerts. An empty
stock response with entirely rejected movement rows also fails as malformed.
Operational failures retain their failure and retry semantics. Rejections remain included in both the `rejected`
and `failures` counters even on a successful mixed run. Unsafe references never
reach the store; the worker skips blank stock SKU references before classification
and persistence, preserving base behavior. Valid movements still contribute to
counts and the latest occurrence.
Hosts consuming `getStock()` or `getStockMovements()` directly must discriminate
`"kind" in row && row.kind === "rejected"` before accessing observation fields.
Item write failures retain an operation-specific reason and, when available, a
SQLSTATE in both the per-item result and failed `SyncCursor.error`; arbitrary
exception prose is discarded. Operational reasons take precedence over rejections
in the failed cursor; retryability follows operational failures independently of
rejection counts.

Provider failures return `ok: false` with neutral `providerError`, when the provider
supplies a typed failure, carrying operation
(`get_stock` or `get_stock_movements`), status, sanitized code and retryability,
and persist that diagnostic in a terminal failed cursor. Stock failure projection
keeps exhausted network reads retryable; stock redirects report `redirect_refused`
and are non-retryable without another GET attempt. Product-sync retains base
client diagnostics and retries, including a non-retryable final network failure.
Disabled, not-ready and bad-identity adapter refusals preserve their typed reason
and retryability in result `refusal` and the failed cursor, without a providerError.
A host may map a failed result to its job's HTTP 502; the
package installs no HTTP wrapper. Terminal cursor-write failure still rejects,
so callers must handle persistence failure rather than assume evidence exists.
Compatibility: cursor reads, running-cursor writes, local stock/class/reservation
reads and stock/evidence writes or SKU evidence resolution now also resolve
`ok: false` instead of rejecting when a terminal failed cursor can be persisted.
Stale-sync recovery resolution runs after the succeeded terminal cursor; its
best-effort cleanup failure leaves that cursor and the successful result intact.

The native stock port retains run identity, counts, item ATP observations
(`activeReserved`, `sellableNow`, `coverageGapQuantity`), alert quantities and
stale gap hours/threshold/detection time in the existing cursor JSON column.
These observations describe warning evidence, not a new ATP admission policy.
Cursor evidence is the latest run and is overwritten by the next run; dedicated
immutable snapshot/alert evidence columns remain a follow-up gap. Current and
snapshot rows keep their existing sync-run columns. Alert fingerprints include
only `requestKey`, `skuRef` and `thresholdKind`. Quantities, severity and run
evidence may change under the same key and return `replayed: true`; a different
SKU or threshold uses a different host key. Reusing a key for a different SKU or
threshold retains the SQL conflict.

The native forward `20261022165000_fulfillment_stock_evidence_replay_reopen.sql`
closes the scheduled alert refresh/reopen gap. A matching identity replay sets
status to `open`, refreshes severity and both quantities (including SQL NULL),
uses `clock_timestamp()` for `last_seen_at` and clears `resolved_at`. It preserves
the row ID, first-seen time, fingerprint and historical `last_sync_run_id`.
The existing resolver can resolve that reopened alert again; an active threshold
remains exempt. The SQL compares the supplied opaque fingerprint and retains
SQLSTATE `23505` for a mismatch. Existing-row replay and resolution serialize on
the row lock; the last lock holder wins, without a chronological freshness promise.
Concurrent first inserts can still conflict, and callers updating multiple rows
must retain consistent lock order. See the [real PostgreSQL replay proof](../../tests/postgres/fulfillmentStockEvidenceReplay.test.ts).
Install the complete canonical catalogue through this forward before stock adoption;
the managed baseline already refreshes/reopens its corresponding evidence.

Migration: alert rows written by 0.22.0's native port carry the earlier whole-input fingerprint; subsequent writes under those keys conflict with SQLSTATE `23505`, and resolve only marks the row resolved while retaining its key and fingerprint, so it does not clear the conflict. Legacy fingerprints are documented only; this change does not rewrite them.

See the [stock parity tests](../../packages/platform/test/fulfillment/stockSync.test.ts)
for native replay, and the [adapter factory tests](../../packages/platform/test/fulfillment/omnipack/factory.test.ts)
for failed cursors, diagnostic safety and mixed admission boundaries.

Product
sync retains additive pack push, missing-metadata skip and sync markers; pull
delegates local ownership and unknown-SKU decisions to host upsert and records
conflicts. Evidence handlers retain GET/authorization/validation/read order with
injected parsers/responders and safe product authorization/read refusal details;
they expose no resolving mutation.

The offline `createCapturedFulfillmentAdapter` factory at
`@openlup/platform/fulfillment` selects only explicitly supplied synthetic command
captures. It is default-off, fingerprints canonical command JSON (object keys in
code-unit order, array order preserved), refuses an uncaptured or changed command,
and requires exact prepared evidence before returning its configured accepted,
refused or unknown outcome. In-memory submission cardinality does not increase on
replay, including an unknown outcome. Captures are fixed at construction and are
not a durable provider ledger. The factory performs no network or database I/O;
an accepted capture proves no physical dispatch or arrival. Its receipt key is
an acceptance identifier, not a generated parcel label. Label operations,
observation verification, readback, stock/product sync, cancellation and pickups
are not exposed. Hosts can separately exercise existing native shipment-spine
label/tracking recording with synthetic evidence; this adapter adds no provider
qualification. Native commerce list/detail and the other existing unsupported
ports retain their `host_binding_required` refusals.

The [conformance runner](../../packages/platform/src/fulfillment/adapterConformance.ts)
accepts readonly FulfillmentAdapterConformanceSubject[] and returns sanitized
FulfillmentAdapterConformanceEvidence containing subject/provider references and
passed operation records; a violated check throws. Adapter-owned offline fixtures
exercise prepared-evidence and fingerprint consistency against the fixture's
expectations (command bytes are not inspected), before-I/O mismatch refusal, requested replay,
unsupported operations, exact absence scope/proof, local-missing unknown, selection
and redaction. An optional host store fixture checks mapped-attempt replay/remap
and draft re-claim evidence; a worker exercise caps contact remapping at one.
Native database atomicity and arrival alignment have separate PostgreSQL
conformance sources. The runner
requires default-off adapter capabilities, and the workers/handlers are unmounted;
no live provider or installation claim follows from fixture proof.

[Delivery alignment](../../packages/platform/src/fulfillment/contracts/alignment.ts)
preserves the arrival-only rule: late delivery extends the next cycle, never stacks
deliveries or moves it earlier. A replacement may settle alignment as `aligned`
only after reaching the customer. Its superseded predecessor is no longer
outstanding, but an in-flight or undelivered replacement still is. Never call
`subscription_delivery_alignment_confirm_replacement` for a replacement that did
not arrive: it records the customer-facing fact "Parcel delivered" and shifts the
cycle later. The note-only operator attestation has no machine arrival predicate
and no production caller in this surface; the
[agent arrival-only rule](../../AGENTS.md#architecture-rules) remains binding.

The invariant "a late delivery extends the next cycle" is enforced automatically
only when native delivery-alignment control mode is set to `auto_align`.
`public.subscription_delivery_alignment_control.mode` defaults to `off` for
rollout safety. Installation alone does not enforce the invariant. The accepted
modes are `off`, `shadow`, `protect` and `auto_align`, selected through
`public.subscription_delivery_alignment_set_mode`. Cases retain their captured
mode and existing protection after later control changes.

Enforcing modes (`protect`, `auto_align`) require the host's renewal path to call
`subscription_delivery_alignment_admit_renewal` before inserting the cycle.
[`createNativeSubscriptionBinding`](../../packages/platform/src/subscriptions/nativeSubscriptionBinding.ts)
already wraps its store with `withNativeDeliveryAlignmentRenewalAdmission`.
A host composing the [raw native renewal store](../../server/adapters/postgres/subscription/automaticRenewal.ts)
directly must add the
[renewal admission decorator](../../server/runtime/subscription/deliveryAlignmentRenewalStore.ts).
Without admission, an enforcing mode halts autonomous renewal with
`subscription_delivery_alignment_admission_required`; keep a direct unwrapped
composition at `off` or `shadow`. The host still selects and schedules the binding.

In enforcing modes, a subscription whose paid history has no activation or
renewal link, such as imported data, holds every due renewal for manual review.
Operators should check for such cycles before switching modes.

Automatic arrival alignment uses the latest arrival plus cadence with an outer
`GREATEST` against the existing next-cycle date, once per settled case.
Subscription locks precede case locks; rollback preserves both protection and
the previous schedule.

`20261110155000_fulfillment_parcel_status_fence.sql` gives both native and
operator cancellation an exclusive transactional advisory lock. Provider-command
enqueue, claim and submission take that parcel's lock in shared mode, then check
its status. Enqueue and submission raise the existing
`fulfillment_provider_command_fence_conflict` (`40001`); claim excludes cancelled
parcels before its batch limit and rechecks after acquiring the shared lock.
Cancelled queued records keep their status, availability and transition history.
Live-parcel ordering, replay and claim/version refusals are unchanged.
These five routines require READ COMMITTED isolation and refuse other isolation levels
before reading or locking state.

The two-int advisory class is `1179665228` (`0x4650434c`, `FPCL`), reserved for
fulfillment parcel cancellation. The second integer is
`pg_catalog.hashtext(parcel_id::text)`, the signed 32-bit hash of the UUID's
canonical text.
A repository-wide audit found existing two-int classes `4100` and `846832106`;
this class differs from both. PostgreSQL's one-bigint advisory key space is
separate. Hash collisions within the parcel class only serialize unrelated
parcels; each status check still reads the actual parcel UUID. Both shared and
exclusive locks are transactional and release at transaction end.

Where applicable the order is request-key lock, existing dispatch advisory lock,
parcel row where already required, parcel-cancellation advisory lock, then command
row. Enqueue retains its original dispatch and parcel locks before the cancellation
lock; claim retains its dispatch try-lock and
command `FOR UPDATE SKIP LOCKED`. Claim and submission add no parcel row lock.
Submission takes the cancellation lock and its existing command fence without
waiting on address SQL's dispatch or parcel locks. Native cancellation takes
its original parcel row lock, then the cancellation lock; operator cancellation
takes it after its existing dispatch and parcel locks, before command locks. No
function requests a parcel row lock after taking the new cancellation gate.

These locks cover ledger transitions, not a transaction spanning the provider
call. Cancellation still owns its existing in-flight provider-effect guards.
Outcome, confirmation and reconciliation record effects already observed; they
do not start a provider request and are unchanged.

The native forwards
[`20261022080000_fulfillment_command_ledger.sql`](../../db/platform/migrations/20261022080000_fulfillment_command_ledger.sql)
and [`20261022090000_fulfillment_delivery_alignment.sql`](../../db/platform/migrations/20261022090000_fulfillment_delivery_alignment.sql)
add command fencing and alignment. Donor fulfillment orders map to
`public.fulfillment_shipments`, and `replaces_fulfillment_order_id` maps to
`replaces_shipment_id`. Subscription identity follows order → cycle →
subscription. [The native translation decision](plans/oss-m08-fulfillment-physical-delivery.md#native-admission-and-delivery-alignment) maps donor activation cycle 1 ↔ native activation ordinal 0, and donor
renewal n+1 ↔ native renewal n. The activation ordinal requires a cycle with no
renewal operation whose linked order is the active `subscription_activations`
row's order for the same subscription. Renewal operation numbers remain ≥1.
Admission selects the highest known paid ordinal, so activation protects the
first renewal and each later paid renewal outranks activation. Successor
artifacts have a greater effective ordinal. Other unnumbered cycles remain
unordered: paid ones require manual review at due admission without minting a
receipt; other unordered cycles prevent automatic arrival alignment regardless
of scheduled date. They neither outrank known predecessors nor silently permit
an autonomous renewal. Shadow mode observes this ambiguity without blocking.

Local pre-dispatch cancellation changes only the shipment locally: alignment
creates no hold or shipment-exception event and does not block other shipments
of the order. An undelivered, unsuperseded cancelled parcel still counts as
outstanding at renewal admission in `protect` and `auto_align`. An explicit
provider exception uses the existing fulfillment-exception hold and notification
rules; alignment observes that active hold to open a case only when control is not
`off`, the order belongs to a paid subscription cycle and the subscription is
active. One-time orders do not open alignment cases. Exception cases never
pause subscriptions.

The overdue-delivery guard applies only to NEW cycle
admission/insert. Existing-cycle renewal and dunning retries never pass through
admission and neither mint nor consume its one-use receipts. There is no
`retry_scheduled` state or change to the payments lifecycle.

[createFulfillmentServices](../../packages/platform/src/fulfillment/bindings.ts)
checks explicit activation, capability selection/readiness, dispatch support,
store/provider presence and host readiness, in that order, before invoking
the dispatch worker, including its write-capable stale-submission sweep.
`FulfillmentServicesOptions` carries in-memory ports and closures; credentials
remain captured by host adapters and must never be serialized with options.
[createFulfillmentContribution](../../packages/platform/src/composition/fulfillmentContribution.ts)
declares structural selected ports, handlers, schedules and routes. Core readiness
retains duplicate event, schedule and route ownership checks. The bundle composer
has an explicit fulfillment slot with no default binder.

Native dispatch uses host-supplied contact preparation and candidate data.
The [reference binding](../../server/runtime/public-reference/m08FulfillmentBinding.ts)
uses one transaction lane and selected store/provider/readiness observer.
The `@openlup/platform/fulfillment/native` entry also exposes
`createNativeFulfillmentBinding` for installed hosts. Its implementation
preserves the reference binding's transaction and refusal semantics; the host
still owns the transaction lane, authoritative reader and authorized edit callback.
The entry mounts no route or schedule and provisions no SQL or privileges.
It acquires the native dispatch advisory lock, then locks the shipment row before
reading authoritative data. Its edit callback requires actor and idempotency
attribution; the host owns authorization and replay receipts. Source edits and
redacted context synchronization share that transaction. All authoritative edits
must use this route. Disabled, capability-selection/readiness and
unsupported-dispatch refusals take precedence over the shared native refusal for
a missing preparation binding. Construction mounts and schedules nothing. The
host synchronizes `fulfillment_dispatch_contexts` during preparation and every
authoritative contact/selection edit under the shipment lock. Claim/begin compare
stored revision with prepared evidence. Submission rechecks paid state, holds,
shipment status, port readiness and selected provider. Direct and command lanes
share a dispatch lock; direct submission supersedes only pristine, never-claimed
queued commands, while effect-bearing history refuses it. ACK records native
`dispatch` evidence, fencing cancellation without asserting an owned label or
physical packing.
The package return contains `services`, `version`, `requiredSchema`, nullable
`dispatch`, `prepare` and `editAuthoritative`; it contains no contribution.
`dispatch` is null when the transaction lane or authoritative reader is absent.
The host passes the returned version/schema and `{ dispatch: binding.dispatch }` to
`createFulfillmentContribution` from `@openlup/platform/composition`, with empty
handlers, schedules and routes. The reference host facade keeps its prior result
shape and delegates services and methods to the package binding.

The native stores implement G14 mapped-attempt persistence, G15 coverage-gap
cursors, G16 injected timed inventory-line reads with native reservation reads,
and G17 atomic received/processed receipts plus separate status chronology.
Inventory authority is unchanged. All new routines, including helpers and
trigger routines, are invokers with `PUBLIC`, `anon` and `authenticated` access
revoked. There is no `SECURITY DEFINER` routine or new execution role. The initial
executor is the deployment owner; a separate service principal requires explicit
least-privilege grants on routines and underlying objects. Install the complete
canonical catalogue; `FULFILLMENT_MIGRATIONS` contains byte-identical sparse
projections. See [native installation boundaries](../../packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue).

Inspect the [contract witnesses](../../packages/platform/test/fulfillment/contracts.test.ts),
[status parity](../../packages/core/test/fulfillmentStatusMap.test.ts),
[port fit](../../packages/platform/test/fulfillment/portFit.test.ts) and
[programme record](plans/oss-m08-fulfillment-physical-delivery.md) for provenance,
declared adaptations and boundaries. The
[native store contract](../../packages/platform/test/fulfillment/postgresStore.test.ts),
[native conformance](../../tests/postgres/fulfillmentNativeConformance.test.ts) and
[alignment tests](../../tests/postgres/fulfillmentDeliveryAlignment.test.ts)
cover persistence and refusal behavior. Callable orchestration, native stores
and the durable command protocol mount no provider adapter, executor or route;
reference composition and activation remain host choices.

## Subscription contracts

The owner decision of 2026-11-15 admits adopter-configured subscription cadence
under §1.3.6: an application may sell subscriptions and one-time purchases and
owns which products and quantities apply in each period. The platform owns no
business list. `SubscriptionEditTerms` and the optional effect-free
`admitSubscriptionTerms` port expose the complete normalized future set for
classic, exact and sized editing. The
[reader contract](../../packages/core/docs/guide/concepts/subscriptions.md#admit-application-subscription-terms)
explains nominal versus effective cadence and refusal behavior. Admission runs
before pricing and durable preview/apply work, including frozen-price and
cadence-only edits. Omitting it preserves existing behavior; no offer registry,
policy engine or core-engine change is introduced.

Apply structurally parses identity before authentication, then checks owned
subscription access, locks the existing actor/key, compares the durable receipt
fingerprint and returns a completed replay before current request limits,
admission, normalization or pricing. A different payload still conflicts even
when current limits would also refuse it. Preview and a fresh apply independently
run current admission. Adopter callbacks and outer HTTP bindings must have no
write effects and must preserve this replay order. This hook is admission of
future edits, not a rewrite of existing obligations or a catalogue publication
fence. Delivery alignment retains its later-only, non-stacking clamp.

The opt-in sized editor is `createPostgresSizedEditor`, composed through
`createOfferDispatchedSubscriptionEditor` alongside the existing classic binding.
Its agreed-plan policy preserves complete quote lines for unchanged exact
SKU/count/add-on matches and quotes only changed lines. A changed quantity
acquires a price for the entire resulting line; a cadence-only edit preserves
counts and agreements. Renewal reads sized events alongside the other pricing
events, so future orders retain the accepted amounts and quote evidence.

The host owns authenticated identity, stored need derivation on opt-in,
exclusion precedence and equality, verified catalogue documents, stock reads and
portion proposal arithmetic. Ordinary edits use frozen `dailyNeed`, never fresh
profile recommendations. `readFacts` runs at candidate discovery, preview and
new apply. For the five sized bundle/mix/plan/portion commands,
`assertCurrentFacts` must lock and reread the host's owned subject/exclusion
rows and optional opt-in need, and reread all selected SKU catalogue facts, on
the supplied transaction connection before SQL apply. It compares those reads
with the apply quote's evidence; subject locks hold until commit. Catalogue rows
are reread, not locked, because a restricted runtime may only read them;
serializing an apply against a concurrent catalogue publication is the named
publication-fence limit. Catalogue evidence includes variant,
SKU and group identity, add-on/sellable flags, document revision and digest,
verification, physical size, demand per unit, exclusion keys and `sellableNow`.
Selected facts are ordered by canonical variant UUID and exclusion keys are
sorted. The preview ledger nests them in `subjectFacts.catalogFacts`, so the
existing SQL subject-evidence equality check refuses preview/apply drift even
when money and frozen lines are unchanged. Stock is reread and compared by this
host check; this is evidence equality, not a stock reservation. Individual add-on
edits retain the existing exact writer's transaction boundary. Missing facts refuse. The platform owns no subject table.
Candidate compatibility is advisory; server policy allows retained/reduced
conflicting lines while refusing new/increased conflicts. Explicit plan-length
edits reject retained conflicts too. Withdrawn lines require exact retained
quantity, or removal/replacement. New/increased quantities must fit absolute
sellable stock; zero or unknown stock does not remove an existing agreement.

Typed `SizedEditPolicy` configures cadence choices, quantities, selected groups,
portion modes/factors and introductory cutoffs. The sized minimum is composition
policy; the classic editor retains its separate SQL minimum below.
For an introductory marker, SQL requires `subscription_sized_intro_phase`
with JSON integer fields `fixedThroughCycle` and `graduationCycle`, matching the
host policy. Missing or malformed configuration refuses. These settings carry
adopter values; the package installs none.

The sized SQL forward adds `configured_offer_version` and service-only
context/apply functions. Classic stays classic on entry, preview or abandonment.
Even unchanged contents require priced review and explicit `resize_bundle`
opt-in consent. Acceptance commits the future template, full merged pricing,
one event, one receipt and the sized binding atomically. Direct sized insertion,
direct binding updates and reverse changes refuse through the binding trigger.
The accepted event and preview are joined through the native accepted event ID
and command key identity. A completed key replays before mutable host/price reads;
a no-op creates no package-change event or notice. Active status, due anchor,
existing cycles, orders and delivery alignment are preserved.

Fixed and graduation-pending introductory subscriptions cannot opt in. Frozen
graduation dispatch/normalization is available for host fixtures, but native
sized introductory acquisition is not supplied: native sized subscriptions arise
only through accepted opt-in. New/increased and opted-in core SKUs are checked
for current active/subscription-sellable state inside SQL apply. Catalogue
publication-head/membership fencing remains a later catalogue boundary.

`createSizedParcelProjection` supports the existing paid-email parcel-note hook.
The host supplies frozen order/cycle correlation and exact retained physical
identity; localization stays with that host. Unprovable facts omit the note.
The projection describes item quantities and frozen cadence, never packing counts.
These APIs supply no account UI, acquisition route, deployment or release claim.

Native notice production uses the existing lifecycle binding and its trusted
`bind` callback. Queued renewal payloads retain `renewalAt`; the binder derives
charge, delivery-window and edit-deadline labels from that instant and its owned
calendar policy. Renewal facts live in the dedicated reminder ledger, isolated
from customer-chosen lifecycle keys. Existing ledger IDs and accepted delivery
keys remain authoritative; typed legacy renewal facts are still readable.
`phaseFactsAllowed` is false after rescheduling; `phaseFacts`
then contains no current acquisition/amount document. Pause notices carry a
window UUID and the cadence-aligned next delivery, and resolved windows are
durably suppressed before binding. Existing source names, aliases and
`subscription-notice:<source>:<id>` delivery keys retain their meaning.

The optional `notices` policy supplies positive integer timing/cap values. The
binding passes timing explicitly to additive renewal and pause producer overloads.
The original signatures delegate with the documented defaults in the forward;
there is no session policy state.
Starter freshness additionally requires the retained marker and correlated
native paid evidence, while the notice phase counts every materialized cycle.
Imported or uncorrelated starter histories may miss the early reminder and use
standard freshness. Complete identity-preserving native store transfer retains
the cycle census; standalone restore-role row imports do not prove that premise.

At-risk discovery uses a service-only SQL definer entry; the replaced internal scan
remains owner-only. At-risk notices use template controls without substituting a
marketing consent gate. Valid accepted receipts and keyed disabled-template outcomes spend their
cause/day allowance; failures, missing recipients and invalid-reference anomalies
do not. Outcome events are neither deliverable aliases nor policy refusals.
Transport idempotency must cover ambiguous acceptance across retry. Operator
escalation requires `bindOperator`; its explicit input contains only notice ID,
case ID and template, with recipient email separately. Operator claims never enter
the customer claim and preserve fresh eligibility, receipt repair and manual
review at the configured idempotency horizon. No live-provider qualification is
established by these captured-delivery mechanisms.

The opt-in classic package editor uses `createClassicPackageRepricer` and
`createPostgresPackageEditor` from `@openlup/platform/subscriptions`. The host
supplies authenticated actor/client ownership, request bounds, the existing
server-authoritative quote engine and `CompositionRulesPort`. Compose that engine
with the current price/catalogue authorities, no promotion or settings ports and
empty automatic/code promotion results. Quote the complete desired base/add-on
set in subscription mode; changing plan days never resizes explicit quantities.
The host maps its opaque composition constraint and nominal plan. An unchanged
nominal plan preserves an extended delivery cadence. A retired current line uses
its frozen renewal amount only for the comparison baseline; retained desired
lines must still resolve in the subscription-sellable catalogue.

For a standalone quote, `createClassicPackageRepricer` can retain a stored
cadence above `MAX_CADENCE_DAYS` when the nominal plan is unchanged and
`allowHistoricalCadence` returns `true`. Only positive safe integers qualify.
The comparison uses frozen billing amounts. The host quote port must accept
the retained cadence for the desired lines. Its checks and subscription terms
admission still apply. This option grants no permission to schedule a new
interval or apply it through the PostgreSQL editor.

Preview has no command key. It records a content-keyed, one-use quote with a
15-minute expiry, current/new totals, ordered line evidence, the host's quoted
composition constraint and template version. Apply persists that accepted
constraint exactly, including null; plan days do not overwrite opaque host data.
Apply uses its own key. A completed key replays its original result before
repricing or configuration reads. A fresh key requires repricing and hash
equality, then the locked SQL checks and drift comparison. The configured minimum is a strict positive integer
in `commerce_settings.value_text` at `subscription_minimum_base_units`; both the
repricer and direct SQL apply refuse missing or malformed configuration. A no-op
has no event, notice or preview acceptance. Existing generic commands retain
their separate contracts. `mapPackageEditError` distinguishes customer request
refusals, durable apply conflicts and generic upstream failures; raw preview
ledger failures remain upstream failures.

The package-editor forward must be admitted and installed through the selected
migration plan before this API is composed. It writes future line/cadence terms
and the accepted full `linePricing` on its existing package-change event. Renewal
reads the newest event that carries a `linePricing` array among graduation and
classic and exact package edits, ordered by occurrence time and event ID, falling back to
retained purchase pricing. Frozen renewal operations keep their existing snapshot. Package editing
never moves the due anchor, writes an arrival or interrupts active service.

The same editor binding accepts `ExactSubscriptionEditRequest` for seven separate
API levers. These requests include their `action`; the classic request retains
its existing shape and result type. The reference store mounts authenticated
preview/apply routes for them with no portal controls. Its demand-driven
plan-length and portion resize policy remains unconfigured; its ordinary classic
and sized editor choices preserve explicit counts. Its paid-email parcel-note
callback is mounted by its paid-mail host for private captured receipts. Proven
sized renewal facts produce a note; classic and acquisition receipts omit it.
See the [editor composition and proof limits](../../packages/core/docs/guide/how-to/build/customize-the-starter.md#edit-a-customer-subscription).

| Action | Future-template effect |
| --- | --- |
| `swap_base_line` | Substitute the requested variant in place, preserving ID, quantity, add-on flag and sort order; refuse an existing target or missing source. |
| `add_addon` | Append a new add-on with a newly assigned ID. |
| `remove_addon` | Remove an existing add-on, including a retired one; missing add-ons refuse. |
| `update_addon_quantity` | Change the existing add-on quantity without replacing its ID. |
| `update_plan_length` | Resize the current base selection through the host composition port and set cadence to the requested plan days. |
| `update_base_mix` | Replace the base set at the same total base-unit count, checked in both the repricer and SQL. |
| `update_portion` | Resize at the current cadence and patch the configured mode/factor; only reduced mode requires a strict unit reduction. Returning to full is permitted. |

Base-set edits replace base IDs and preserve add-on IDs, relocking the complete
remaining template at current recurring prices. Individual line edits preserve
the other IDs. Swap-to-self, unchanged add-on quantity, and unchanged plan/mix/
portion sets are SQL no-ops after the ordinary ownership/payment/version guards
and before preview acceptance or the locked-cycle check. Missing add-on removal
is a refusal. A reduced-mode request can fail its repricer before SQL's same-mode
no-op. Exact previews return hash/expiry and persist their ordered pricing
evidence with empty totals; they do not attach the classic price summary.
An exact plan change persists the accepted quote’s composition constraint. The
host sizing policy changes its `value` only for a plan-length constraint; a
unit-count constraint keeps its value and other host data as cadence changes.

`createExactSubscriptionRepricer` uses the recurring-only quote engine and the
existing `CompositionRulesPort.resizeComposition` seam. The optional
`createSubscriptionSizingRules` implementation accepts host daily-need facts,
unit demand/capacity, quantity policy and `SubscriptionPortionModes` configuration.
It preserves selection, apportions proportions with deterministic remainder,
transfers units toward demand coverage and refuses unservable results. Neither
mode factors nor a vertical demand formula are platform constants. Quantity
floors remain with the applicable host sizing policy; the classic editor's
configured minimum is not an extra blanket guard on these individual levers.
There is no stored customer-exclusion check or subscription-line inventory gate.

Every real exact edit emits `subscription.customer_self_service.<action>` with
full accepted `linePricing`. Renewal selects these events along with classic
edits and graduation; the lifecycle dispatcher aliases all seven to the existing
`subscription.package_changed` notice. Receipt replay still precedes repricing.
The service-only exact-lever migration must be installed after the shared editor
ledger migration. It does not change delivery-alignment or replacement-arrival
authority.


Native purchase renewal attachment uses
`createPostgresPurchaseRenewalWriter` and `activateNativePurchaseWithRenewal` from
`@openlup/platform/subscriptions`. Declare the purchase first, then supply trusted
purchase-time template identity, cadence, line prices, stock source and sandbox
authorization/method evidence. Registration saves those facts before activation;
the unchanged captured-payment activation RPC records an attachment obligation
in its own transaction. Completion separately writes terms, lines and actual
method health atomically. The convenience wrapper requires independently
committed queries, such as `Pool.query`, rather than an enclosing transaction.
A failed facts or completion writer returns a pending attachment while paid
service remains active. Hosts drain `writer.pending()` and retry `complete()`;
rows without facts require resubmitting the original purchase facts. Changed
accepted facts refuse; attachment replay does not reset a later method state.
After successful completion, including a replay, the writer attempts an optional
template unit on its existing query executor. A crash before that unit leaves the
completed purchase without a template, as before; a later replay can fill it in.
The unit writes only while there are no template lines and `template_version = 1`,
so it preserves later edits and graduation. Lines and the optional price context
are atomic with each other, but are separate from completion.
Both materialization and resolution use admitted logical draft lines saved in
order metadata. Per SKU, the template sums quantity, takes the earliest zero-based
ordinal and uses the admitted unit price only when all its lines agree. Different
prices for one SKU skip the whole template and pair with
`subscription_template_unavailable`, `ambiguous_line_price`. Add-on roles come
from retained `renewalTerms.linePricing`, read through the existing completed
purchase terms reader, with false when no retained role exists. Effective order
positions split by promotion allocation are never the template or price source.
The resolver evaluates each original draft line using admission's currency,
validity, mode-dependent sellable flags and entry precedence. For a derived
subscription line, it uses the native draft verifier on the stored quote and
draft at the order's creation time. It takes the list from the verified base
entry. A derived line that fails verification leaves the price context missing.
Exactly one matching
list sets a still-NULL list/currency pair; missing or ambiguous lists leave it NULL
and log a neutral reason while the template can still be materialized.
The optional unit catches only SQLSTATE classes 42 (access), 22 (data) and 23
(integrity), logs `subscription_template_unavailable` plus the SQLSTATE once, and
keeps the completion response. All other failures propagate. On a caller-bound
transaction it uses a savepoint to discard failed optional work without aborting
the transaction. The writer first attempts `SAVEPOINT native_purchase_template`:
success establishes the savepoint; only SQLSTATE `25P01` identifies independently committed
pool queries, which continue without one. Other savepoint errors propagate. This
detection calls no database function and opens no explicit transaction. No runtime
grant is added; missing template access leaves no template and native edits stay refused, as before this change.
Graduation retries NULL context with the same resolver inside a best-effort
savepoint, retaining its existing add-on precedence, service and due anchor.
The runtime has no direct privileges on the attachment or method-event tables;
fixed definer readers expose pending identifiers/readiness and completed snapshot
fields. `subscription_renewal_purchase_terms(uuid)` additionally returns the sealed
retained renewal terms to the service role, without direct attachment-table reads. Method reads and cycle correlation use existing
method/term and activation rows rather than opening either new table.

Reference fields can contain identifying strings, including payer, method,
evidence and acquisition references and host-supplied event keys. Hosts should
use opaque references instead of personal text. The attachment and method-event
tables and method-state references have no privacy-lifecycle erasure path yet;
they retain the privacy lifecycle's current erasure-coverage limit.

`createNativeRenewalCodec()` preserves the `native.purchase-renewal.v1` dialect
for legacy zero-shipping terms and uses `native.purchase-renewal.v2` when a
`native.renewal-terms.v1` retained-terms document is present.
It derives schedule, client, cadence, native template version, lines, money and authorization from durable
rows, template identity from saved purchase facts, and logical cycle correlation
from the activation's paid cycle plus the paid-cycle count matched against the
native counter. Incomplete history refuses freezing. Frozen original retry and
external-attempt counters are zero; later retry counters belong to the retry
obligation. Agreement policy is `lock_until_edit`, proration is `none`, and
the retained document supplies renewal delivery pricing. A shipping-threshold
agreement freezes currency, flat fee and free threshold; product payable after
product discounts is paid below the threshold and free at or above it. Fixed
paid shipping also requires an explicit retained-terms document. The original
zero-only SQL registration remains available; the package writer calls
`subscription_register_renewal_purchase_with_shipping(uuid,jsonb)`. Retained
facts come from the accepted server quote/offer, never mutable current settings
or browser-supplied prices. The claim binds the destination and snapshots the
actual retained shipping amount. Old zero-shipping snapshots keep their existing
marker and fingerprint. The frozen wire includes the full nested port snapshots
and the flat SQL fields, with no `_host` metadata. Its fingerprint is lowercase
UTF-8 SHA-256 over JSON with object keys sorted by JavaScript string order and
array order retained, excluding only the fingerprint field. The revision owns
these bytes; existing database snapshots always take precedence over current
terms and decode without host closure state. Schedule and authorization identity
fields use UTC ISO strings with six fraction digits. The SQL millisecond cycle
key truncates the fraction to three digits without rounding; it is a label,
while row lookup and comparison retain the full microsecond instant.

A retained acquisition marker fixes the promised second-delivery discount and
its subtotal/rate basis, configured minimum payable, graduation lines/pricing and
normal cadences. An unchanged subtotal keeps the exact promised discount; changed
lines use complete retained list evidence with ceil rounding or the saved rate
fallback, bounded by the configured minimum. Existing frozen operations win
before any current-terms read. Before the first unlocked third delivery, a
subscription-locked transaction graduates an unedited template, preserving
add-ons and pricing evidence in the subscription event. An edited template may
normalize its still-introductory cadence; an already selected normal cadence
stays. Open payment/renewal obligations refuse graduation. Graduation does not
advance the due anchor, pause service, execute payment or rewrite an old cycle.

Supply the transaction runner to BOTH `createPostgresRenewalStore(executor,
codec, withTransaction)` and `createPostgresRenewalSettlementPort(executor,
codec, withTransaction)`. A retained snapshot refuses settlement preparation
without it. Preparation writes integer effective product positions with retained
catalogue/allocation evidence and a separate shipping adjustment before the
existing deferred order-total constraint commits. Matching prepare replay adds
neither positions nor shipping. Host composition must keep each callback on one
connection through commit/rollback; a query-per-call pool is not a transaction.
The settlement factory supplied to the native binding can pass this same runner
as its third argument. Invoice composition uses the existing charged-total mapper
with original subtotal, product discount and total, so delivery remains separate.

`createPostgresSandboxRenewalRail` and `createSandboxRenewalPolicy` are explicit,
no-key simulation, with `succeeded`, `declined` and `ambiguous` scenarios. They
reuse the native operation's prepared/acknowledged attempt and record sandbox
observations in the existing outcome ledger; no additional attempt store is
created. ACK loss or ambiguity never permits redispatch. A trusted sandbox
`observe()` call can supply a matching late terminal observation before the
incumbent renewal transaction applies it. This is no PSP or real-mandate
qualification. The subsequent native method-reference lane supplies explicitly
selected real-provider method collection, recorded health and bounded repair
authority; it still requires host authentication, provider ingress and route
composition. Initial
method health is healthy only with the registered sandbox method evidence;
`writer.transitionMethod()` records later missing, pending, unchargeable or
healthy states with immutable event identity and expected-state comparison.
Original renewal charging retains its previous method and mandate evidence
behavior when no recorded reference exists, even with real-provider history.
Once any reference row exists, every native reader selects strict recorded
authority, including inactive, revoked or expired references. Account-support
health and lifecycle admission also select recorded authority for provider
history without a reference, including evidence linked through an initial order.
New purchase completion always writes the method state atomically with its terms.
A financial decline alone does not assert that a method disappeared. Recovery
composition must exercise an actual unhealthy state, repair it with fresh method
evidence, then authorize recovery; service stays active throughout.

The [installed PostgreSQL witness](../../tests/postgres/subscriptionPurchaseRenewal.test.ts)
uses restricted runtime connections, real tarballs, writer failure/rollback,
database restart and fresh processes. Purchase composition inputs remain fixtures
until the joined checkout/payment proof. Matching succeeded or refused terminal
history now replays before due eligibility, including after cancellation; changed
identity, fingerprint or frozen input still refuses. Cancellation never admits
new or nonterminal work. The [public renewal replay witness](../../tests/postgres/subscriptionPublicRenewal.test.ts)
checks zero-write terminal replay, actual unhealthy-method repair, exhaustion,
stock wait and whole-day payment lateness using genuinely past schedules.
The [upgrade admission witness](../../tests/postgres/subscriptionPublicRenewalUpgradeAdmission.test.ts)
checks concurrent claims, accepted edits and delivery during cohort capture.
The [upgrade recovery witness](../../tests/postgres/subscriptionPublicRenewalUpgradeRecovery.test.ts)
checks provider-attempt reconciliation, retry handoffs and frozen-generation readback.

The hosted failure port now carries applied-transition attribution end to end:
`applyFailedResult` returns optional nullable `paymentAttemptId` and
`openDunningCase` requires nullable `failedPaymentAttemptId`. The shared leaf
passes `applied.paymentAttemptId ?? null` even when application replayed; it
never infers a current/prepared attempt. Preflight, decline, action-required and
replayed action-required parent paths use this leaf. Managed fresh eligible NULL
attribution refuses SQLSTATE 55000. See the package changelog's Migration notes for this release
and [managed replay/host mapping](DATA_AND_MIGRATIONS.md#m10-9-attempt-replay-control-fixtures).
Native `RenewalFailureHandoffPort`/`RenewalStorePort` serve a distinct graph.
The [native retry store](../../packages/platform/src/subscriptions/postgresRetryStore.ts)
receives neither `openDunningCase` input nor `failedPaymentAttemptId`/`paymentAttemptId`;
there is no native attribution receiver to ignore the field. Native stores do not
yet implement duplicate failure-observation replay with attempt attribution.
Parity remains a REGISTERED follow-up with owner M10 and the migration owner's
explicit future acceptance.

Place server orchestration in the platform package's `subscriptions` entry and
browser-shareable declarations in its type-only `subscriptions/contracts` entry.
The experimental `subscriptions/retention` entry exposes the pure cancellation
offer policy and managed retention wire validation to browser consumers. The
[package entry](PLATFORM_PACKAGE_REFERENCE.md#subscription-contracts-and-renewal-port)
links to this owner for concrete carriers, the unchanged hosted
cycle/refusal/failure contribution and its characterization. Hosted RPC carriers stay distinct from native claims;
the local prepared-attempt type projection preserves the existing M07 shape
without a cross-module contract edge. Pure cadence/retry arithmetic remains in
`@openlup/core/subscription`; adapters own SQL translation and hosts own channel,
mandate, identity dialect, pricing, stock selection, trusted actor and copy policy.
Initial terminal replay in the native retry binding returns from the immutable
receipt before any settlement, rebinding or case propagation. Prepared retry
readback retains the existing non-terminal `retry_scheduled` disposition while
awaiting evidence. The native runner treats only explicit execution failure or
`requires_action` as synchronous refusal; bare failed status requires readback.
See the [host preconditions](CANONICAL_CONTRACTS.md#subscription-port-boundary)
for cycle correlation and frozen retry authorization.

A native prepare commits cycle/order/items/settlement/reservation and attempt;
a native outcome commits settlement, outcome, schedule/counter and reservation.
Verified recovery must bind the same cycle and commit settlement/receipt/case and
counter together. The recovery-truth forward gates these paid effects on an
applied captured settlement from the payment owner. Evidence retained for review
returns `payment_failed` without changing the obligation, counter, stock or case
and without a paid recovery receipt. The payment-truth event remains its durable
review/replay evidence; it does not consume the attempt's recovery receipt. The
native retry driver reports a row error for reconciliation instead of success.
Genuinely paid recovery keeps its existing effects and immutable receipt. Managed create/prepare and failure RPCs remain separate units;
no transaction spans external payment execution. Never interpret missing ACK or
nullable money as permission to execute again. Frozen revision, fingerprint,
original timestamp text and nested snapshots survive retries and future edits.

Logical cycle number and native renewal counter are separate evidence-bound
fields; an activation or legacy ambiguity never licenses a blanket offset.
Future terms and receipts require an atomic command store.
Stock recovery is restricted to never-executed stock refusals, with transaction-bound
all-line reacquisition and fencing. A provider-owned or ambiguous attempt cannot
be reset by a wait ledger. The [design](plans/oss-m10-subscriptions-renewal-dunning.md)
keeps serving composition outside this implementation step. The package's native
renewal store consumes an injected executor and a required wire-snapshot codec:
the host supplies exact identity/fingerprint bytes, frozen revision and explicit
logical-cycle correlation. Existing operation snapshots take precedence over
mutable future terms. The retry store calls N1 without implementing M07 payment
execution, and preserves its prepare replay fence. The generic native executor
uses the P1 ports with injected input/identity/classification policy. The initial
binding opens the existing donor-keyed case first, then links N1 bookkeeping in
the M07 terminal transaction. Initial terminal replay reuses its immutable
failure receipt after later case changes or recovery; conflicting terminal
evidence still refuses. Subsequent failures retain their separate case advance. G23, transaction/correlation policy and runtime selection remain host
composition.

The native `createPostgresStockWaitStore` consumes N3 and the native M06 ATP
seam through an injected executor, transaction callback, worker identity and
wire-snapshot codec. Candidate discovery returns `StockWaitFrozenCase`, with a
nullable case for refused operations not yet captured. Frozen graph bindings,
deficits, original schedule and fingerprints remain distinct from mutable terms.
Frozen discovery requires an active subscription on its current schedule; paused
current waits remain open. Deficits report own reserved units separately from free ATP;
missing units subtract both from the requirement. Closed or pending-payment
resume callbacks return null without writes; paid fulfillment-pending orders
can complete realization admission.
Recovery checks schedule, generation and expired lease; N3 refuses any prepared,
acknowledged or settled payment graph. Stock locks and whole-basket rollback
belong to SQL. A resumed wait requires paid cycle/settlement, consumed stock and
a local fulfillment obligation; it records no parcel arrival.

Stock-wait admit, refusal recovery and deficits translate SQLSTATE `55P03` into
recognized inventory-admission busy details. The public `runRenewalBatchRows`
omits a row throwing recognized busy from its result array, including on the
normal-due path, and continues without an in-call retry. Busy alone does not
fail the batch or add an error outcome. Other thrown errors still produce
`status: "error"` with `reason: "renewal_processing_failed"`.

`createPostgresStockAvailability` exposes read-only new-purchase ATP through the
native seam. Its soft priority uses the native horizon installed via
`inventory_renewal_protection` (default 14 days); native hard holds remain
protected. Callers cannot request a renewal exemption, a horizon differing from
the installed value or an excluded order. Only the fenced renewal allocator
uses that exemption. The managed contract retains its fixed 14-day horizon.
Native safety and channel exposure are zero in this seam. This is no advance
future-cycle hold or
one-time checkout mutation contract. Existing own commitments can remain admitted
when observed stock drops below them. Native sales also respect the per-source,
per-SKU limit after consumption. Only a trusted owner can
[confirm a count covering consumed units](../../packages/core/docs/guide/concepts/checkout.md#confirm-a-warehouse-count).
The provider count, live holds and soft demand retain their original meanings.
Sync diagnostics compare observations and local holds. Use the installed ATP
read for admission. Physical coverage still depends on truthful warehouse
evidence. The managed SQL surface has its own proof below.

[Native witnesses](../../tests/postgres/subscriptionStockWaitCases.ts) and
[stock-accounting witnesses](../../tests/postgres/subscriptionStockAccountingCases.ts)
cover refusal recovery, whole-basket rollback, fairness, X/Y replay and refund
independence. Capability selection requires passing real PostgreSQL evidence;
source installation and offline adapter tests alone leave stock recovery unavailable.
P8 owns serving composition and G23. No executor or schedule is installed here.

### Managed stock wait and ATP
Evidence: historical record, 2026-11-13. Not reader guidance.

The managed rail installs the service-role stock-wait SQL functions and shared
provider ATP seam. A managed `NewPurchaseStockReadPort` adapter is available
from the inventory entry through `stockRpc` over the managed forward
`20261025109000_inventory_new_purchase_stock_read.sql` (controlled
by the M11 control group). The TypeScript stock-wait port and `stockRecovery`
remain unavailable for package composition. The exported
`MANAGED_SUBSCRIPTION_STOCK_CAPABILITIES` values are unchanged. SQL behavior is covered
by [managed pgTAP/real-PG probes](../../tests/postgres/subscriptionManagedStock.test.ts);
these do not select a serving executor or prove a hosted installation.

M3 freezes the original unpaid cycle/order/payment binding and snapshots. Its
all-line reacquisition shares a subtransaction; shortage rolls back partial work
before recording waiting. Replenishment reuses that graph, and captured and
uncaptured candidates rotate independently of processing. Provider-owned or
ambiguous money cannot be reopened. Waiting retains the original schedule and
active subscription; late settlement/delivery supplies the later-only shift.
Stock secured is not payment, realization is not parcel arrival, and no payment
I/O runs inside these SQL transactions. M4 retains M2 recovery eligibility and
excludes waits before the normal LIMIT. M5 maps started/resumed transactional
notices and admits positive customer cancellations to the configured winback
scan after its minimum cancellation age.

`createPostgresSubscriptionWinback` explicitly selects winback only, outside the
lifecycle notice dispatcher. A customer cancellation event must match the
current cancelled episode. The existing native intent key identifies that episode;
the delivery key `winback:<subscription UUID>` suppresses repeat sends across
episodes. The native receipt rail has only accepted and failed states: accepted
is its non-failed outcome, while failed remains retryable. An accepted send is
recorded before its cancellation event. Session exclusion serializes sends for
one subscription; a persisted receipt under the subscription key or retained episode intent key reconciles an ambiguous transport result before claiming or sending.
The worker rechecks source, subscription, consent and controls after host binding
and immediately before send. Reactivation after planning refuses delivery.

The trusted host configures `commerce_settings.value_text` at key
`subscriber_winback_policy` with a JSON object. Omitted fields preserve the
installed native behavior with `requireRetentionConsent: true`,
`minCancellationAgeDays: 14`, `maxCancellationAgeDays: 120` and
`excludedCancelReasonCodes: []`. The window includes the minimum and excludes
the maximum. The planner and send-time source recheck compare the stored
`subscriptions.cancellation_reason` to the store's exact codes. Null reasons
pass this check. Unknown fields, invalid types, inverted bounds and exclusion
arrays with empty, non-string or duplicate members refuse. An invalid
exclusion list raises `subscriber_winback_policy_invalid` before a claim can
change the intent, even if its source or recipient has also become ineligible.
Installation seeds no policy row.
Only winback can disable this consent gate. Starter composition must explicitly
set it true; an adopter can explicitly set it false. The account choices API exposes
newsletter and offers, not retention; a trusted host can record
`retention_marketing` consent in the native consent store. Starter integration
must show consent refusal and host-recorded consent, or add its own capture.
Rendering, the localized account landing and reactivation confirmation remain
host composition; this worker neither mounts pages nor activates recap/review.

Managed ATP subtracts live provider hard holds, fulfillable-location safety and
remaining active subscription demand within 14 days. Only the concrete
order/cycle allocator may use the renewal exemption; a one-time order cannot
obtain it through metadata or hold kind. Refund of cycle 1 or a renewal preserves
future-cycle hard holds and soft demand. M17 fills the existing managed exposure
hook with retained outstanding channel commitments. Its channel-only admission
locks stock before ATP, then calls the unchanged M06 allocator; the ordinary
read-before-admission window remains a registered limitation. No subscription
lock or ordinary allocator wrapper is added. Existing own commitments can
survive a lower fresh stock observation, as in the donor. The managed SQL does
not establish an advance reservation lifecycle or a package purchase-write port.
See [managed installation and refund boundaries](DATA_AND_MIGRATIONS.md#managed-stock-wait-atp-and-refund-parity).

### Renewal port recipe

The `@openlup/platform/subscriptions` entry exposes the hosted
cycle, refusal and failure mechanisms with injected policy, identity forwarding
and an honest native capability descriptor. The browser-safe
`subscriptions/contracts` entry emits no runtime values. Its concrete carriers
cover frozen obligations, claims and leases, nullable verified payment evidence,
dunning repair, command receipts, stock waits and lifecycle message descriptors.
These declarations and mechanisms do not install a store or activate a runner.
Hosted compatibility snapshots stay host-owned; native frozen snapshots remain
concrete. The hosted blocked result remains `skipped`, separate from native
`deferred`. The [naming map](plans/oss-m10-subscriptions-renewal-dunning.md#unchanged-hosted-contribution-and-naming-map)
records the unchanged contribution and type-only M07 projection.
[Characterization](../../packages/platform/test/subscriptions/renewalCycleMechanism.test.ts) preserves
order, replay, receivers, raw errors and stored-null retry behavior.

A hosted due reader that selects retry-lane cycles supplies the selected
generation as `HostedRenewalDue.retryAttempt` (`0` for a first attempt).
Right after the snapshot read and before any write, `executeRenewalCycle` and
`recordRenewalPreflightBlock` return `skipped` with `renewal_selection_stale`
when the snapshot's `retryAttempt` differs, so a decline applied after selection
can neither start nor fail the next rung before its `next_retry_at`. An omitted
value performs no check; a `null` never matches and always refuses. The
native retry driver keeps its own `nextRetryAt` re-read.

Preserve original schedule text and all host-generated key bytes. A due listing
is not a lease. Logical cycle numbers require evidence-bound correlation with
activation and the native counter; legacy ambiguity stays explicit. Native
prepare/outcome/recovery transaction units differ from the managed RPC sequence;
external payment execution never belongs inside a database transaction. Reuse
`@openlup/core/subscription` for pure retry and cadence arithmetic.

Reader guidance for renewal timing and captured protection lives in
[Subscriptions](../../packages/core/docs/guide/concepts/subscriptions.md#subscription-delivery-alignment).
After rollback to `off`, shadow cases are admitted. Captured protected cases
still pass through admission; a deferred result may carry a durable case.
`manual_review` cases keep deferring until resolved.

Native N2 supports generic bundle commands and command-bound receipts through
`createPostgresSubscriptionCommandStore` and the P1-shaped
`createPostgresSubscriptionCommands` adapter. The host supplies one transaction
connection, trusted actor/client authorization and future-term SKU/composition
translation with address validation; address mutation remains unsupported. Preview
persists a quote separately; apply commits future terms, events and the receipt
together. Equal bundle fields, add-on quantities, plan length, native resize
lines/cadence, package templates and same-UTC-day slides return a terminal `noop`
preview before repricing, without a quote. For an unquoted direct apply, the native store probes
preview in a savepoint and keeps only a noop receipt; other probes roll back
before ordinary apply, preserving quote-required refusals without extra writes.
`originalState` is the subscription state stored by the original
execution, preserved on replay. Native refusals return `outcome: "refused"` and
a closed machine-code `reason`. Unrecognized PostgreSQL diagnostics and host
refusal text map to `subscription_command_invalid_input`; provider and customer
text never pass through. Under the actor/key lock, preview and apply compare
the original host request before calling `futureTerms`: a stored terminal receipt
returns immediately, and a matching stored preview supplies its already-bound
translation to apply. Later host address/catalogue changes cannot preempt replay;
changed requests still refuse as idempotency conflicts. The lifecycle-closure forward enables explicit pause through this adapter. Pause
closes open cases as `paused`, revokes their recovery tokens, skips queued notices
and terminalizes unpaid cycles as `skipped`, their nonsettled intents as
`cancelled`, and payable unpaid orders as `cancelled`. A sending notice remains
owned by its dispatcher. Cancellation converges on the same unpaid cleanup with
`cancelled` cycles; paid cycles and existing parcels keep their obligations.
Prepared, live-leased or ambiguous payment work refuses closure atomically.
The fixed authenticated pause wrapper delegates to the same closure while
retaining its original authority.
It fires the explicitly named order line-sum constraint at the end of commerce
cleanup while still in its definer context, then puts that constraint back into
deferred mode. The invoker trigger and its definition stay unchanged; service
calls keep deferred checking. A mismatch still raises `23514` and rolls back.
Its error detail exposes the caller's own order identifier and declared/line
amounts, after the wrapper's owner check; no commerce-table read grant is added.


`SubscriptionLifecycleTerms` configures pause days/calendar months, slide bounds,
order-now delay and reactivation delay through `binding.lifecycleTerms`. These
trusted terms are a separate SQL argument; customer payloads cannot override
them. Existing SQL signatures retain compatibility values. New overloads have
no defaults and admit exactly the existing action set. Generic quote/edit
branches and preview are unchanged. Lifecycle skip, changed-date slide and order
now use the stored edit window: exact cutoff passes, later requests refuse.
Pause, resume, cancel and reactivation have their separate eligibility rules.
`order_now` and `reactivate` require literal `confirmedChargeTiming: true`,
healthy method evidence and renewal terms. They schedule eligibility without
executing payment in the command. Reactivation clears cancellation markers and
increments the template version once.

Structured `SubscriptionCancelSurvey` and `SubscriptionSaveOffer` accompany
pause/cancel commands; slide accepts a retention reason. The host may inject
`retentionReasonCodes`; legacy string callers retain string payloads. The
nonmaterialized `subscription_retention_outcomes` view selects pause/cancel
events carrying a survey or offer field, without a price change or discount
grant. Legacy strings are not parsed into structured projection values. It has no browser
or service-role SELECT grant. The account-support transcription preserves these
same command carriers. The new lifecycle terms contain no retained purchase,
pricing, cadence-offer or acquisition override. Stored receipts replay before
reading changed host timing policy; a changed command still conflicts.
Timed auto-resume, its system-event alias and starter portal mounting are
separate integrations. Native multi-cycle prepaid and prepared-attempt composition
remain unsupported in the subscription composition descriptor. The payment schema
descriptor declares `paymentSchemaDescriptor.preparedDurableStore` supported. The unbound native descriptor keeps stock recovery unavailable;
the explicitly selected M10 reference binding declares it selected, with the
composed PostgreSQL witness. N1 retry recovery is selected after its store proofs. The
[Subscription port witnesses](../../packages/platform/test/subscriptions/portFit.test.ts) test
each port amendment, and the [native baseline](../../tests/postgres/subscriptionContinuityBaseline.test.ts)
exercises the complete current prefix without subscription SQL additions.

### Composed subscription module

`createSubscriptionServices` exposes one explicitly enabled host executor and
checks readiness before invoking it. `createSubscriptionContribution` in
`@openlup/platform/composition` describes one `subscriptions-renewal` schedule
bound to that same callable. Neither factory installs a timer or selects a
population. Disabled composition supplies no job; a selected module still needs
its run port and complete catalogue schema observation.

`createNativeSubscriptionBinding` from `@openlup/platform/subscriptions` composes
renewal, delivery admission, retry and stock wait inside one host-owned durable
population lease. The [reference binding](../../server/runtime/public-reference/m10SubscriptionBinding.ts)
joins that pipeline to the existing public `createSubscriptionContribution`
from `@openlup/platform/composition`, retaining the same job and trigger.
The pipeline itself returns services, schema and realization admission without
importing the composition module. Hosts compose those two public factories.
Public `createNativeRetryDriver`,
`withNativeDeliveryAlignmentRenewalAdmission`, `createPostgresRenewalSettlementPort`
and `nativeSubscriptionSchema` also allow explicit host composition. No additional
package entry or automatic executor is installed. Supply the complete installed
catalogue identity, readiness observer, transaction lane, original frozen mandate
and payment-owner ports. The payment readback must identify the exact prepared
retry attempt; a sandbox host reuses its payment simulator's persisted attempt
and observation, never the purchase ingress to settle the renewal. The retry
readback's optional `sourceEvidence` carries the payment owner's source kind,
observation reference/status/time/fingerprint and exact attempt reference into
the existing recovery truth transaction. Sandbox recovery requires all six,
with `verifiedEvidenceRef` equal to `sandbox:<observation ID>` and the exact
observation instant as `occurredAt`. Ordinary renewal completion does not qualify
this recovery path. Preserve the original saved method authorization time;
a prepared ambiguous attempt is reconciled without another dispatch. The native binding locks the subscription and resolves its immutable destination
in the same writable transaction as final snapshot construction and claim.
Lower-level callers supply the transaction callback to `createPostgresRenewalStore`.
The frozen `shippingAddressRef` is the destination UUID; later address changes do
not rewrite it. Until cycle shipping quotes are available, `shippingQuoteRef`
is the explicit typed `{ kind: "zero_shipping", shippingAmountMinor: 0 }` marker.
It is distinguishable from an issued quote reference, and non-zero renewal
shipping amounts still refuse. Existing frozen operations replay their retained
wire. A host supplies the batch limit; its existing default is preserved.
Both normal-due and stock-recovery rows use the existing `runRenewalBatchRows` isolation: a thrown row yields an
`error` result with `renewal_processing_failed` and later rows still execute. A row
throwing recognized inventory-admission busy is omitted instead, as described
under the native stock-wait seam.
Static admission precedes G23;
existing cycles, prepared attempts and retries bypass new-cycle G23. Off without
a captured case performs no G23 call; captured protected cases retain authority
after rollback. Denial defers without terminal refusal. Protect-mode arrival
releases the original schedule, whose expired lease resumes its stored snapshot.
The [composed real-PostgreSQL table](../../tests/postgres/subscriptionComposition.test.ts)
exercises off, protect, arrival, rollback, dunning, stock, prepared and static
admission, shared execution, frozen mandate refusal and committed replay.

Retry selection filters already paid/settled obligations before limiting the
batch. Ordinary retries require the frozen mandate and evidence-bound logical
cycle. Replacement-method authorization and consumption remain installed N1
store duties. A committed
prepare never authorizes another execution: the host must read that exact retry
attempt through M07, rather than reuse the aggregate's original payment handle.
`failureProgress` compares an immutable failure receipt with the durable case;
propagation completes an interrupted rung, while committed case progression
ends replay without rewriting cases, notices or events. These are invoker reads
under the existing host privilege model, with no new database object. Prepared
attempts remain reconciliation duties even when provider execution throws.

Stock-only recovery keeps the original frozen identity and claim generation.
`realizationAdmitted` delegates to N3 only after actual paid realization; stock
arrival alone cannot emit a resumed notice. No automatic renewal operation
pauses, suspends or interrupts an active subscription. Managed stock descriptors
continue to declare SQL surfaces and unavailable TypeScript recovery; the served
managed runner and account aggregation are unchanged.
The six native renewal reservation, release, expiry and stock-wait routines
enter the same inventory admission gate inline, before lock-bearing work, with
the shared helper's busy and isolation codes. Their invoker rights, original
execution grants and caller relation privileges remain unchanged. Custom invoker
runtimes need no new grant; the shared helper stays owner-only. Only stock-wait
admit maps admission busy errors; the reservation adapter preserves raw errors.
The shipment destination view reads the pinned document or the order's current
document without writing or acquiring preparation locks.

`subscriptionLifecycleTemplate` maps existing lifecycle events plus M5 stock-wait
started/resumed events to M04 templates. Payment failures use the installed
numbered templates: attempt 1 selects `-1`, attempt 2 selects `-2`, and all other
values (including absent or zero attempts) select `-3`. The public
`SubscriptionLifecycleFact` type is also exported from `./subscriptions`.
`createSubscriptionLifecycleMessages`
forwards truthful typed facts and their original idempotency key to M04, without
inventing pause or parcel-delivery facts. The [reference facade](../../server/runtime/public-reference/subscriptionFacades.ts)
binds opaque recipient/template references to M04 transactional delivery, whose
receipt owns sending and replay. Rendering, consent and recovery-link authority
remain M04/host responsibilities. `createSubscriptionCommandExamples` supplies
neutral customer skip and operator slide examples through the existing command
port, preserving actor, time and key. Authentication and client authorization
precede this facade. M12 retains account aggregation. The installed consumer
covers enabled execution and readiness, actor and lifecycle-identity refusals.

`createPostgresLifecycleMessages` is a native scheduled-host binding over the
existing dunning queue, reminder ledger, typed outbox and subscription events. It maps native
activation and customer pause/resume/cancel/skip/slide/bundle-edit facts to the
existing lifecycle templates; it does not invent a parcel arrival or service
pause. Both reminder producers run explicitly in this scheduled operation.
New system notice keys live in the typed outbox rather than the customer command
event namespace, under a separate `subscription_notice` aggregate so pending notices
do not block ordinary subscription outbox work. Legacy event reads require the notice's own event type; existing IDs
and `subscription-notice:<source>:<id>` keys remain valid across the carrier change.
Base pause ledger reminders keep their original reminder source and key. Their
subscription/UTC end-day bucket prevents a second window notice, and unsent rows
undergo the same live-window check before delivery. A resumed or missing window
is durably skipped; an open match supplies its window facts without re-keying history.
The at-risk cause/day cap counts accepted and disabled history from both carriers,
using retained typed keys after terminal outbox payload compaction.
Accepted or terminally skipped outbox notices are completed, including receipt-first
reconciliation after an interrupted completion. Customer lifecycle confirmations
keep their own event IDs and receipts.
For address-change events, a host uses either this binding or an outbox handler, not both, because their idempotency keys differ and the customer would receive two mails.
`run(limit)` accepts 1–100 and mounts no HTTP route or scheduler. Supply one
exclusive autocommit connection per `withSession` callback, host-composed transactional delivery
send/read-receipt ports, and a trusted recipient/rendering/access-link binder.
Session advisory locks serialize matching sends without holding a database
transaction across delivery. Accepted receipts prevent sequential replay sends;
dunning finalizers retain the native claim-token fence. Failed delivery changes
notice/receipt work only. Failed event/reminder receipts stop automatic selection
after six recorded attempts. Missing recipients, disabled controls and refused
transactional consent terminally complete event/reminder notices in
`subscription_notice_refusals`, under the same per-source advisory lock. Those
rows are excluded before the batch limit and survive connected transfer;
restoring a recipient, control or consent never resurrects that source. Refusal
records are not delivery receipts and contain no recipient or rendered content.
Expired dunning claims at their native attempt
ceiling remain visible for host repair. These outcomes never pause service.
Operator-requested `payment_recovery` notices inherit the latest same-case
customer `payment_failed` template and payload, ordered by `created_at DESC,
id DESC`. Their own notice ID, key and recovery path remain the delivery
identity. Missing source history settles skipped with `notice_source_unavailable`.

The optional `dispatch` policy accepts `leaseSeconds` (60), `maxAttempts` (6)
and `transientBackoffSeconds` (900). The optional `recovered` policy accepts
`windowSeconds` (172800). These are neutral safety defaults. Starter hosts must
supply all four values explicitly from their typed configuration. Every supplied
value must be a positive integer within
the PostgreSQL integer range. Malformed objects, unknown keys and coercion refuse
before any producers or claims run. `run(limit)` retains its default of 25.

A returned failed receipt with `retryable: false` settles failed. A failed receipt
with `retryable: true` or an omitted disposition requeues dunning at the SQL clock
plus the configured backoff. The run result counts these notices in `requeued`.
Read, binding, send and finalization exceptions leave native notices sending for
lease reclaim and increment the invocation's `failed` counter. Accepted receipt
readback precedes binding and eligibility checks. The same receipt and notice
key own acknowledgement recovery. At the configured attempt ceiling an expired
claim remains visible for host repair.

Before recipient lookup, binding or sending, an unaccepted recovered notice
requires its current case to be `recovered`, with `recovered_at` at or after the
inclusive SQL-clock window cutoff and matching subscription/client UUIDs.
Ineligible history settles skipped with `notice_recovery_ineligible`. Accepted
old history reconciles sent through its existing receipt. The direct queue
retains one recovered notice per case. The [delivery witness](../../tests/postgres/subscriptionNoticeDelivery.test.ts)
exercises routing, disposition, recency and tuple-version conservation through
the restricted runtime. The [task record](plans/oss-m19-v.md) carries the
separately owned recovery-host handoff and its remaining proof boundary.

Recipient and send-control/consent helpers retain their native rules. The runtime
can read arbitrary client contacts and invoke reminder producers directly; SQL
does not authorize end users or jobs. Keep the binding behind the trusted job
host, never a browser-controlled endpoint. Rendering, locale, link authority and
transport idempotency on ambiguous acceptance remain host responsibilities;
captured proof does not qualify a live communications provider. The
[notice task record](plans/oss-m19-g8.md) assesses the eight function-only grants and
the [PostgreSQL witness](../../tests/postgres/m19NoticeIsolation.test.ts) exercises
the selected binding and its failure/replay boundaries.

## Invoicing contracts

Reader guidance: [Compose invoicing](../../packages/core/docs/guide/how-to/build/invoicing.md).

Managed invoicing adapters are unchanged by the optional
`@openlup/platform/invoicing/postgres` composition. The
[captured native invoice record](../../packages/core/docs/guide/how-to/build/invoicing.md#capture-sandbox-invoices)
retains its source witnesses; the reader guide above owns composition and
refusal guidance.

`createInvoiceServices` and `createInvoiceContribution` are exported through
`@openlup/platform/invoicing`. Explicit provider selection and host readiness
precede factory construction or claim. Factories bind the existing issue,
correction, delivery, document/settlement sync, duty collection and history
services; there is no module cron or second executor. Contributions describe the
host's existing handlers, schedules and routes without registering them. The
reference binding is inert by default. The accounting runtime retains its job
lease and authentication. Only explicitly selected module execution checks
readiness and enablement before constructing a gateway or claiming a lease;
unselected accounting jobs retain their in-lease skip and failure recording.
Injected service factories have no invocation order scope, so the host refuses
targeted module runs before leasing rather than executing an unscoped job.

Migration: the pinned seller forwards add eligibility sidecars and first-claim
wrappers. Claims retain the SQL-returned seller, revision and mode separately
from installed buyer/line facts. New eligible obligations reuse the first
claimed seller, including independently eligible corrections. Native correction providers receive
the correction claim's seller, revision and mode in their `before` facts; legacy obligations
keep execution-time fallback. Unknown or unsupported seller selection refuses
before claim. Native reversals use the request wrapper's correction branch.
Managed order-scoped correction claims refuse because the pinned correction
wrapper is unscoped. Issued documents are never rewritten. Managed order-status reversals call the
seller request wrapper with their order identity, reason and original payload;
the wrapper preserves the incumbent result and marks only new obligations.
Managed paid and handoff contention surfaces as a typed
`AccountingInvoicePersistenceError` with cause `55P03` and no database effect.
The adapter emits a structured refusal diagnostic before throwing, so automatic
and operator fail-soft handoffs remain visible to operators while dispatch
continues. The diagnostic identifies the source kind and ID and records
`retryable: true` and `effectMayHaveSucceeded: false`. There is no automatic
retry; operators can recover the missing request. Other error handling,
including identity conflicts, is unchanged.

Place invoicing contracts and descriptor interpretation in the existing platform
package's exact `invoicing` and type-only `invoicing/contracts` entries. The module
has no graph edges, provider dependencies or environment discovery. The host owns
fiscal/identifier/rounding policy, frozen facts, seller, M07 reads, storage, registry,
M04 delivery and authorized M12 history. Missing parity returns typed unsupported
before writes. A structural-executor native store is supplied; the host owns the driver and independent transaction lane. Seller reads select the current
host configuration before the next claim, scoped by order or null for unscoped
claims, never by duty. The seller wrapper freezes the first-ever claim, using revisionRef as
the claim wrapper revision. Delivery settlement retains provider identity, retry
delay and uncertain receipt hints. Native takes
`p_evidence.retrySeconds`: a whole number of seconds clamped to 60..86400,
otherwise 900; `retryable:false` parks at infinity. The
[invoicing reference](../../packages/core/docs/guide/how-to/build/invoicing.md#select-the-ports) describes
delivery retry evidence, correction, payout item and account-lineage seams and
their source witnesses.

Native invoicing freezes buyer inputs atomically with the first owed-duty capture,
including the payment-truth path. The customer-billing invoice store reads that
component for later host fiscal composition and checks installed buyer facts.
The existing facts installer runs separately, so it cannot serve as that freeze
point. Profiles, provenance and the second address line remain lossless; existing
historical duties without a component and historical facts keep their behavior.
No adopter switch is needed for first capture. See the
[billing storage owner](DATA_AND_MIGRATIONS.md#customer-billing-profile-and-invoice-buyer-data)
for selection precedence, atomicity, retention and exact transfer.

The [invoicing design](plans/oss-m09-invoicing.md) separates the available issue helpers and
native persistence and explicit service composition from activation. The
conformance helper consumes offline adapter fixtures and returns filtered case evidence; it installs no provider or
runtime route. Its [contract tests](../../packages/platform/test/invoicing/adapterConformance.test.ts)
cover parent recovery, exact absence and distinct payout item receipts.

The issue helpers preserve donor sequencing: claim, local preflight, snapshot,
fresh money read, final preflight, provider create/recover, fenced finalize.
Compatibility callbacks bind existing host claims and payloads without replacing
`InvoiceStorePort` or inventing provider proof. Canonical lines and allocation
verify saved amounts; legacy delivery residuals remain a compatibility path.
Hosts supply seller, dates, tax defaults, labels, channel resolution, descriptors
and exact key bytes. Handoff helpers preserve fail-soft dispatch and the explicit
standalone strict option; they register no executor and change no native gate.

Correction and reversal helpers use the same compatibility callback boundary.
`runInvoiceCorrectionJob` validates the persisted outbox identity before projection,
requires recovery on retries and carries the claimed generation to both outcomes.
`createInvoiceReversalHandlers` preserves host event adapters and keys and passes
through the RPC action (`voided`, `correction_requested`, `corrected`, `no_invoice`);
it adds no money or fulfillment dependency. The reference
host selects only an explicit `correctionRecovery` bridge. The legacy provider
method alone is unsupported before claim; a conforming bridge owns exact lookup,
parent validation and positive BEFORE/zero AFTER translation. Unknown outcomes
remain failed/owed recovery work, never evidence of absence or success.


`createPostgresInvoiceStore` binds the reviewed native duty/fact/claim/reversal
RPCs through an injected executor. Missing or unsafe host facts consume no owed
duty and install no facts. Clearance and observation host projections remain
unsupported in this store.
Delivery is supported only with the host's explicit M04 envelope projection;
SQL primitives alone do not establish that envelope.
The local-only constructor for the reference Postgres adapter adds effective
delivery as a separate position: shipping charges less shipping discounts,
omitting a zero delivery amount. Product positions and delivery close to the
paid order total. The positive-delivery end-to-end witness remains blocked by
native checkout conservation, so this source continuation does not prove that
path. Its zero-tax positions do not establish fiscal parity.
`INVOICING_MIGRATIONS` separates native child-document corrections and explicit
host fiscal facts from managed base-row corrections and managed projections.
The approved durable-duty re-pin voids a stored reversal after a proven
before-send create failure or authoritative absence; retryable readback stays
unknown. Readback selects the latest capture fault per source kind and ID,
including terminal faults and resolved receipts. Cutover source seeding precedes
FK-bearing invoicing tables, so its scan does not hold order/accounting FK locks.
The six-case native conformance witness covers these boundaries.
Native paid fulfillment constructs only the shipment spine: accounting disabled, unavailable or locked cannot delay a renewal parcel.
Managed wrappers retain their existing behavior.

`collectInvoiceDuties` consumes sweep/prepare/finish ports; the independent binding
reports an unavailable sweep without exposing raw database errors. Each call
commits separately. Missing facts remain owed, stale claims cannot finalize, and
an interrupted preparation remains recoverable through the persisted lease.
The [native host binding](../../server/runtime/accounting/invoicingDutyBinding.ts)
uses one autocommit query per phase and is invoked explicitly through accounting
runtime collection. No scheduler or provider activation is installed. The
[continuity proof](../../tests/postgres/invoicingContinuity.test.ts) exercises
locked accounting, capture errors, lost capture markers and late issue/replay.
The pinned 192000 replacement isolates duty capture from captured settlement
and dunning recovery; paid/handoff facts remain the sweep's recovery source.

`runNativeInvoiceIssueJob` binds native claims to local and fresh M07 evidence
and explicit provider ports. Only create claims dispatch; their attempt count
is the native generation. Non-observed local evidence remains unavailable and
continues to the fresh read; a local observed mismatch/blocked result settles blocked before that read. A fresh mismatch/blocked result is durably blocked;
unavailable is retryable before send. Readback claims only read the provider and
finish found or record absent/unknown. A stale preflight or finish is a claim
fence: no failure write and zero updates. The host invokes this helper explicitly;
P7 still owns seller freezing, policy admission and service composition.

Registered M07 limit: `payment_truth_readback` still joins accounting documents.
Operator ACCESS EXCLUSIVE schema DDL or a denied readback ACL can block/refuse
the overall call. This pre-existing limit is not repaired by M09; the continuity
witness covers ordinary accounting locks and isolated capture/marker failures.

The native store's bounded `discoverDuties(limit, afterDutyId?)` read returns duty/order IDs
that have no installed fact revision. It neither leases nor changes rows and
excludes stored reversals. Hosts can read their facts and call `installFacts`
before the split preparation sweep; discovery therefore needs no fiscal snapshot.
Pass the last returned duty ID as the next cursor, even when its facts are
unavailable. UUID ordering reaches later targets without changing owed rows;
restart without a cursor after exhaustion to include concurrent captures.

The read side exposes delivery, PDF validation/filename, accepted-document sync,
payout item sync, document history and `createInvoiceReadModel`. Host facades keep
SDK/HTTP imports, original keys, legacy columns, storage and M04 presentation.
Callback mode requires an explicit `terminalFailure` binding before claim.
With CTL-M09-3's 191000 pin, a native host binds `failedBeforeSend` by settling
`failed_before_send` with evidence `{phase:'before_send', retrySeconds}` for bounded
backoff, and `terminalFailure` with `{phase:'before_send', retryable:false}` for
terminal no-reclaim. The optional `createPostgresInvoiceStore` delivery projection
supplies the host envelope; `runInvoiceDeliveryJob` store mode supplies fenced
finalizers. Missing projection refuses before leasing. Per-row projection or
document-read exceptions settle retryable `failed_before_send` with generation-based
backoff; envelope mismatches settle non-retryable and park. Other valid leased rows
continue, with no uncertain receipt for these unsent failures. Uncertain transport
or lost local acknowledgement cannot become another send.

The account-history host projection verifies owner/order before its query and
keeps correction parent, signed total, currency and download availability. Invoice
owner/order/document checks compare standard UUID identifiers by value, including
uppercase and mixed-case spelling. Echoes retain their source spelling; opaque
host references, provider references and artifact identities remain case-sensitive.
The [restricted native witness](../../tests/postgres/invoicingCaptured.test.ts)
checks owned history and PDF access with alternate UUID letter case. Operator auth
precedes query and customer ticket ownership precedes PDF fetch/validation. The
reference browser client consumes the host route without importing the server
entry and filters diagnostics to closed codes. Runbooks, correction intent and
all mutation writers stay host-owned. Inspect the [read-model witness](../../packages/platform/test/invoicing/readModel.test.ts)
and [delivery/seam witness](../../packages/platform/test/invoicing/delivery.test.ts).

The managed payout facade preserves legacy batch/payment calls and aggregate
counts. The package reports reused receipts across item scopes as identity
conflicts and continues without an extra write. Item-level recorded evidence
requires the host's item-capable settlement port; legacy aggregate counts do not
prove that granularity. The [native delivery contract](../../tests/postgres/invoicingDelivery.test.ts)
exercises the package adapter/job against pinned 191000, checking returned results
and delivery, receipt and attempt rows for claim, send, uncertainty, retry/default
delays, terminal parking and stale fences. The host must still supply authorized
envelope facts and conforming M04 transport; no default activation is installed.

## Account and support contracts

The account/support module occupies the existing platform package's
`account-support` and type-only `account-support/contracts` entries. Its isolated
module-graph row has no value or type edges: the R1 implementation uses only its
own structural injected ports. No provider SDK, environment reader, host source
or owner implementation enters the module. This subpath placement needs no new
package, dependency or release lifecycle.

Reader guidance: [Compose account and support services](../../packages/core/docs/guide/how-to/build/account-and-support.md).
The account-read diagnostic slice retains its original wrapping, failure details
and bounded logging. The reference binding selects no driver by default.

The five browser-safe envelopes transcribe owner vocabulary locally, as required
by contracts isolation. Executed TypeScript equality and real-driver assignability
checks detect drift; they do not create a second command or invoice engine.
Invoice access retains M09's order-scoped history/download authorization shape.
Self-service, Customer 360 and operator envelopes declare future composition,
not landed executors. See the [R1 plan](plans/oss-m12-account-support.md) and
[consumer reference](../../packages/core/docs/guide/how-to/build/account-and-support.md#choose-the-imports)
for available behavior and exclusions.

The contribution factory in `/composition` publishes the two existing account-support entries and selected
owner dependencies, namespaced ports and route descriptors. Null selected slots
remain required but unbound. Dependencies must name entries actually provided by
the selected identity, communications, fulfillment, invoicing, subscriptions or
inventory contribution; payments stays injected because it has no such module
contribution. No owner engine or fallback dispatch is introduced.

The reference composition is inert and default-off, like the M10 recipe. It
re-observes the host's complete catalogue and selected schema requirements before
each guarded entrance, using the same callable for service/port/route aliases.
M04 owns notice delivery and deduplication, and R4 owns issue-recovery notices;
M12 installs no second handler or scheduler. Browser route elements and paths
are injected, preserving the host's distinct customer/operator authentication.
The static and subscription serving entries remain unchanged. The optional
`commerceOwner` selection accepts the host-built `createM11CommerceReferenceBinding`
result through a local structural type and forwards its contribution, ports,
routes and triggers. R5b does not construct M11 or import its adapters. Its already guarded
services never enter a second M11 binding or M12 callable guard. Host-bound
checkout/recovery and ATP callables stay behind their owner boundaries; the
existing outbox registry supplies inert effect descriptors during host construction
and is supplied separately as `commerceRegistry`, retaining handler
identity. No second dispatcher, installer or stock policy is introduced.

## Operations and diagnostics

The `@openlup/platform/operations` module separates browser-safe
validation, alert projections and injected BFF clients from the Node
`operations/server` mechanisms. `operations/contracts` contains only DTOs and
ports. Separate settings, pipeline, alerts and control-plane methods preserve
request/result types; there is no operation-name dispatcher or second domain
command engine. Existing callers keep compatibility imports.

The [control-plane handler](../../packages/platform/src/operations/server/controlPlaneHandler.ts)
checks injected admin authorization before a typed read or mutation, validates
requests and results, maps replay conflicts to `CONFLICT`, and keeps raw SQL
errors out of responses. The host binds the existing request-reference callback.
Its [package characterization](../../packages/platform/test/operations/controlPlaneHandler.test.ts)
also pins authorization before malformed-body parsing, unsupported methods without
port work, injected operator-field refusal and strict request/result validation.
JSON key normalization and replay receipts retain their exact port boundary;
heartbeat evidence is forwarded unchanged. Invalid results and upstream failures
retain safe responses without exposing private error details. These synthetic
handler cases do not qualify a deployed authorization or persistence binding.
The [SQL executor adapter](../../packages/platform/src/operations/server/controlPlaneStore.ts)
uses the existing fixed invoker-rights routines, hashes the complete command and
retains receipt identity on replay. Its capability-local operator allowlist is
independent of identity membership; neither is substituted for the other.

The [watchdog kernel](../../packages/platform/src/operations/server/platformWatchdogService.ts)
accepts typed evidence and a typed evaluator. Host channel keys are opaque and
remain correlated through decisions, sink receipts and ledger writes. The kernel
retains the existing `webhook` key for skipped-attempt audit rows; the reference
keeps its existing channel enum and persisted values. The maintained public
[reference binding](../../server/domains/platform/platformWatchdogService.ts)
supplies the existing domain evaluator. The package retains keyed queue ordering,
bounded concurrency, draining on failure, serialized alert delivery, persistent
backoff, escalation and snooze semantics. A host can build
`createBatchedWatchdogAlertUpsert` once per run to group up to four already
admitted writes. The host prepares detached inputs and applies its existing
store transition, then returns one zero-based indexed outcome per input. The
adapter checks the complete reply before settling individual writes. `checkOnly`
evaluates without ledger or notification writes. The smaller
[control-plane tick](../../packages/platform/src/operations/server/controlPlaneWatchdog.ts)
evaluates enabled persisted job failures and records the existing heartbeat key.
Alert overview uses a stale or absent heartbeat to report unknown health even
when the alert list is empty.

Settings and pipeline handlers preserve the existing read/result projections;
the host owns their stores. Membership invitation/role/removal remains identity
work, and shipment refresh remains tracking work. The SQL projection has no tester,
email-template or provider tables. These entries add no managed provider parity
or activation evidence. The [module record](plans/oss-m14-operations-portability.md)
retains the remaining M14 evaluator/default portability, role, lifecycle and
transfer obligations; this bounded slice does not complete that programme.

The maintained [portable reference binding](../../server/runtime/public-reference/m14OperationsBinding.ts)
composes that retained evaluator and job catalogue with host-supplied evidence,
ledger, heartbeat and report ports. Its default sink captures each invocation's
alert ID, dedupe key, severity and time in memory. `delivery: "captured"`
identifies an in-memory observation, not notification delivery: `notified` stays
zero, and capture records no notification attempt or delivery cadence in the
host ledger. A later selected sink can attempt delivery immediately. An explicitly
selected sink remains an adapter, and its failures/backoff remain visible in the kernel result.
Check-only evaluation neither records heartbeat nor writes notifications/alerts.
Missing evidence yields a bounded unavailable result; absent heartbeat keeps
the existing overview health unknown. Raw domain payloads stay with the ledger.

Alert and pipeline reads retain their existing typed handlers and administrator
authorization before port access. The Node host admits the exact configured Host
before body reading, then enters the existing observed-route wrapper on the
decorated raw request. Public deployment policy and alerts method refusal run
before request adaptation; the existing BFF dispatcher and admin preflight run
after it. Adaptation failures use the bounded BFF error response, and safe request
references correlate response headers/errors with one route log. The existing pipeline
route is classified as a mutation by public deployment policy and is refused
before authorization; the alert overview is the available admin readback on this host.
Request bodies, authorization values, query contents and upstream exception prose
are excluded from those logs. Unsafe caller references are replaced by the
existing request-ID policy. This callable composition mounts no routes or jobs
and creates no database privileges; hosts own those selections. The portable
Node reference host can explicitly mount its two existing admin reads as a
separate composition, without adding a watchdog HTTP entrance. Money, order,
identity and provider truth remain with their domain owners.

The admin schemas validate shape only: they do not authorize a request
principal, select a setting/control capability, or scope tenant/entity data.
The host MUST authorize the current principal for the admin operation and
enforce its allowed settings/control keys. Where data is tenant- or
entity-scoped, it MUST also bind the injected port to that authenticated scope.
The host MUST return only approved operator fields and keep secrets out of read
projections. The generic watchdog performs no built-in content redaction; the
host supplies privacy-safe evaluator or `normalizeDecision` output to the
injected ledger and sink. The native `platform_alerts` table stores free-form
message/payload and has no tenant key, so the host MUST apply its privacy policy
before persistence or delivery and limit tenant/entity diagnostics to the
intended operator audience.

The [operations witnesses](../../packages/platform/test/operations/) preserve the
existing behavior assertions. The existing
[installed consumer](../../scripts/packages/platform-cold-consumer.ts) exercises
typed calls, authorization/input/output refusals and the real native invoker role,
including durable replay/conflict, checkOnly and a second-process restart.
Its executed result, rather than this source description, establishes proof.

## Risk contracts

The risk contribution retains the existing Core evaluator,
rules, thresholds and reason vocabulary at `@openlup/core/risk`. The isolated
[platform schemas](../../packages/platform/src/risk/schemas.ts) retain strict
objects, coercion/defaults and CSP-safe `jitless` initialization. The
[type-only contracts](../../packages/platform/src/risk/contracts/index.ts)
match their inferred output types. The
[Node entry](../../packages/platform/src/risk/server/index.ts) exposes the existing
paid-order assessor, hashing and structural persistence factories; it loads no
provider SDK or pg runtime. Native declarations use the existing data executor
type (the data entry retains its optional peer type requirements).

The managed evidence client also needs host-provisioned commerce order/payment
reads; the frozen baseline risk RPC grants alone do not grant those reads.
Hosts own client construction, runtime selection, trusted authorization and
actor mapping, hash secret and mode. Mere existence of a native operator row
is not application authorization. No route, executor, worker, schedule or flag
is selected by importing these entries. Reference client/UI and implementations
remain in place until the separate delegation phase. Privacy integration and
operational transfer composition are separate obligations.

The assessor reads canonical order money and successful payment evidence,
hashes its existing subject references, leaves uncollected signals at zero and
persists `risk:<outbox-event>:<order>` with a newly generated occurrence timestamp.
Missing payment retries; missing order, invalid money and idempotency conflicts
retain their fatal classifications. Do not infer a universal allow from shadow:
review/block can make the existing fulfillment consumer acknowledge without
dispatch even when SQL creates no hold.

The [SQL preservation witness](../../tests/postgres/riskControl.conformance.test.ts)
keeps both rails distinct. Native shadow non-allow creates a case without a hold;
managed shadow creates neither. Native assessment fingerprints omit timestamp
and evidence; managed fingerprints include them, so a retry at a new timestamp
can conflict. Managed requires succeeded payment; native SQL accepts a paid
order without an intent while its adapter still requires settled evidence.
Native decisions after closure refuse except notes; managed decisions can change
a closed case. Managed admin readback returns `replayed: false`, even for a SQL
replay; native preserves the SQL replay field. Native blocklist lookup uses active
rows and their reasons; managed additionally applies starts/expiry times and
projects `exact_blocklist_match`. These are characterization facts, not corrected
policy. Any correction needs its own behavior-change approval.

`RISK_MIGRATIONS` is an unchanged sparse asset projection of the native post-order
control unit, which also contains other modules' objects. Follow the
[catalogue contract](../../packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue);
it is not a standalone installation history. See the
[R1 record](plans/oss-m15-generic-risk-controls.md) for scope and evidence.

R2 completes the separate delegation phase described above: reference schemas,
ports, hashing, assessor and both persistence adapters now use the same package
implementations. `risk/server` additionally exposes the unchanged admin handler
factories with injected HTTP/BFF types, responder and trusted authorization, plus
`createRiskBindings` for list/detail/decision callables and the incumbent outbox
risk slot. Its new graph edges are value-only to browser risk schemas and
type-only to HTTP/BFF. The reference wrapper retains request-context responses;
client and UI remain application source with their captured behavior.

`createRiskContribution` in `@openlup/platform/composition` describes the risk
callable and explicitly selected admin routes. Its handlers and schedules are
always empty, so commerce remains the sole paid-event executor. It declares the
existing pure commerce projection dependency. The
[default-off reference recipe](../../server/runtime/public-reference/m15RiskBinding.ts)
requires injected schema readiness, preserves host actor mapping and exposes no
default routes. The neutral [admin witness](../../packages/platform/test/risk/adminHandlers.test.ts)
and [composition witness](../../server/runtime/public-reference/m15RiskBinding.test.ts)
are authored falsifiers; execution status belongs to the task record.

`createRiskPrivacyContributor` adds a bounded structural M03 contributor through
`risk/server`. Register it explicitly in the existing identity contributor registry
with `risk` required. Its five logical resources cover assessments (including
evidence and subject hashes), blocklist entries, review cases (including hold
links), case events (including actor links and notes), and idempotency facts.
Native replay fingerprints remain covered even without a separate replay table.
The host supplies read-only subject mapping and a per-resource retention policy;
missing owners, incomplete declarations, foreign ownership or an unsupported
erasure disposition remain unresolved. No retention period is supplied by the
platform. Risk rows, audit, replay and linked holds are never deleted here.

The read port returns one result per resource, explicitly available or unavailable;
empty known resources use an available empty result. Partial or malformed result
inventories refuse export. Unavailable resources are omitted from data and named
in coverage; nested credentials refuse through M03's document validator. Export
coverage describes readable data, independently of policy coverage. A complete
policy may explicitly retain unreadable resources; missing policy never permits
erasure. Policy text and adapter diagnostics are not echoed into receipts.

`createRiskPrivacyBinding` returns this contributor for host registry composition.
Portability is deferred by default; an optional opaque host value is carried
unchanged without invocation, transfer/restore validation or an M14 import.
No reference route or R2 binding is changed. Identity retains authorization,
transaction rollback and receipt replay, including its managed erasure refusal.
See [identity personal data](../../packages/core/docs/guide/concepts/personal-data.md#personal-data-coverage) for the
orchestration and completion limits.

## Application file upgrades

Moved to [Upgrade application files](../../packages/core/docs/guide/upgrade/application-files.md#plan-and-reconcile-conflicts).

The `@openlup/platform/lifecycle` entry exports the injected-query
`inspectLegacyPostgresInstallRoles` helper. Its fixed read-only observation is
limited to `legacy-fresh-bootstrap-role-prerequisites` and
`rolePrerequisitesMet`; it adds no role, DDL, migration path or installation
readiness decision. The [data owner](DATA_AND_MIGRATIONS.md#legacy-fresh-bootstrap-role-observation)
defines the legacy prerequisites and actual PostgreSQL refusal evidence.

Evidence (historical record, 2026-11-13):

The [owner-local witnesses](../../packages/platform/test/lifecycle/appUpgrade.test.ts)
exercise custom files, conflict/stale-plan refusal, exact byte comparison,
filesystem boundaries, interruption/replay and a real child-process SIGKILL.
The existing [cold consumer](../../scripts/packages/platform-cold-consumer.ts)
adds an installed public-export app-file operation, interruption/resume,
unchanged brand/theme and type/refusal checks without optional peers. Executed
results establish proof; authored witnesses alone do not. The
[neutral disposable recipe](PLATFORM_PACKAGE_REFERENCE.md#application-file-upgrade)
uses this boundary without claiming a complete npm or database upgrade service.

The [installed application witness](../../scripts/packages/application-upgrade-proof.ts)
adds two executable versions of a disposable control application to that cold
consumer's existing native PostgreSQL scenario. Before the application fixture
grants, the canonical runner observes the complete installed migration ledger
and object inventory; its applied count supplies the caller's schema ordinal.
Both application versions use that same schema and installed package set. Their
own restricted login executes real control writes and reads through the installed
operations adapter. The witness retains customized and unmanaged files, refuses
a divergent managed file before writes, interrupts an actual replacement,
resumes and runs the new application, then rolls compatible application code
back while retaining durable data. The application fixture's explicit grants
are separate from qualified-install role acceptance. This scenario neither
upgrades the database nor qualifies another schema, host or OpenLup version;
an authored witness establishes no passing execution result.

### Application command-line tooling

The Node-only `catalog/testing` subpath reads inert JSON via `catalogue check`.
`catalogue project` explicitly imports an owned module with the operator's process
permissions and runs the same checker once against its external scratch subject.
The checker verifies executable rule bindings through the publication rules owner.
The installed [catalogue guide](../../packages/core/docs/guide/how-to/extend/catalogue-extension.md)
owns the subject, replay, exit codes and offline evidence limits.

The tool-only Node executable
[`openlup`](../../packages/platform/src/lifecycle/openlup.mjs) ships inside
`@openlup/platform`. It is separate from imported engine entries and adds no
package, host bundle or dependency installer. Use the executable from your exact
installed package set; a source candidate does not establish availability in an
older release. `openlup --help` gives the installed syntax.

For a local npm installation, run `npm exec --no -- openlup --help` from the
application root. The examples and report rechecks below use the bin name, as
inside an npm script; use that same npm prefix in an ordinary shell. `--no`
prevents fetching an unrelated package when the local executable is absent.

```sh
openlup upgrade plan --root ./my-app --from ./previous.json --to ./candidate.json --schema-version 53 --json
# State-changing: exclusive access to my-app is required.
openlup upgrade apply --root ./my-app --from ./previous.json --to ./candidate.json --schema-version 53 --json
```

The snapshot shape, conflict rules and interruption recovery are described in
[Upgrade application files](../../packages/core/docs/guide/upgrade/application-files.md).
The ordinal above is illustrative. Explicitly managed dependency declarations
are application files, not tarball paths; artifact acquisition and verification
remain under the package/provenance route. CLI plan classifications are
`application-owned` for unlisted paths, `locally-customizable` for unchanged
upstream paths and `upgrade-managed` for paths changed between snapshots.

`openlup verify` is the composed application's single diagnosis command:

```sh
openlup verify
openlup verify --app ./application-observations.mjs
openlup verify --app ./application-observations.mjs --json
```

With no `--app`, it returns `unknown` and loads no application code. The explicit
module must export `createVerificationInput()`, returning the existing
[`ReadinessInput`](../../packages/core/src/readiness/contracts.ts) from the
application's actual composition. Reuse its selected contributions, complete
loaded package inventory, binding objects/callable identities, event vocabulary,
owned exemptions and bounded read-only schema observer. Do not build a second
module catalogue or mark a declared name as a bound adapter. Binding keys retain
the existing `package/module:port-or-job` identity (or `package:subject` when no
module is selected). A trigger observation must reference the actual `run`
function and match the declared cadence.

The application owns this module. Importing it explicitly trusts its code; the
CLI provides no sandbox. The module must not write stdout. It must assemble
observations without booting a server,
registering timers, replaying migrations or sending effects. Its schema observer
must use read-only credentials/operations, return the observed database and
migration identity, and close resources it opens within each observation. The
CLI neither discovers application modules nor reads a `.env` file implicitly.
Candidate identities must be sanitized identifiers, never credentials or URLs
containing credentials.

[`verifyApp`](../../packages/platform/src/lifecycle/appVerification.ts), exported
through `./lifecycle`, calls the existing `checkReadiness` evaluator. It invokes
only that supplied schema observer, never an adapter operation, handler, route or
schedule. Each finding includes observed state, cause, fix, recheck and separate
declared/bound/checked/unknown evidence. A missing port names the exact binding
key; an unwired schedule names its actual callable/cadence relationship; a schema
mismatch names the existing migration requirement. Fix composition in application
source or apply the appropriate migration through its owner, then rerun the same
command. Probe failure or wrong database identity stays `unknown`; catalog
presence does not establish SQL behavior, authorization or provider delivery.
`ready` means the supplied readiness observations agree, with those limits.

Text and JSON share the same findings. JSON is one stdout object with
`formatVersion: 1`, `command`, `state` and `exitCode`. Diagnosis adds its boundary
and findings. Parsed upgrade reports carry one top-level `conflicts` array and
include the plan or applied paths where available. Refusals name schema-range
or managed-file conflicts. Exit codes are
`0` for satisfied/completed, `1` for unsatisfied/conflict, `2` for unknown, `64`
for invalid invocation/JSON and `74` for operation or application-loading failure.
The verify assembly stage can report an exact allowlisted public diagnostic in
the cause. Other exception details are withheld. An I/O failure during apply may
follow completed writes. Resume with the identical snapshots under exclusive
access.

The [diagnosis witnesses](../../packages/platform/test/lifecycle/appVerification.test.ts)
and [installed CLI witness](../../scripts/packages/distribution-cli-proof.ts)
exercise the three repair reports, read-only effect boundary, exit codes,
ownership, conflict refusal and interruption/resume. The CLI witness acquires integrity-pinned published `0.35.0` and `0.36.0`
platform archives before running the command. Its application executes each
version's public lifecycle entry, refuses a divergent touched file before writes,
stops after a real replacement and resumes without changing local theme/policy.
The fixture harness prepares dependencies; the upgrade command never installs
them. Registry unavailability or an integrity mismatch fails the proof.

## Existing-store transfer and recovery
Evidence: historical record, 2026-11-13. Not reader guidance.

The connected native profile retains both open and accepted package quote
previews, with their original acceptance key and event reference. Restore places
these rows after their client, subscription and event parents; replay compares
the retained rows without reopening accepted quotes. The
[transfer witness](../../tests/postgres/connectedStoreTransfer.test.ts) covers
both states. The qualified composition proofs append the editor unit to their
current suffix only; issued prefix counts and identities stay unchanged.
Selecting these source units does not qualify an installation or activate a
restored target.


The finite profile retains immutable order adjustment rows, including renewal
shipping charges. Capture and restore preserve their row and order identities,
amounts and timestamps under the existing aggregate limits. Shipping adjustments
have no promotion reference; related promotion data keeps its existing profile
boundary. Restore inserts these rows after their order parents in the same
transaction and preserves the deferred total checks.

The finite native table profile includes dunning cases, fenced notifications,
reminder-ledger rows and transactional delivery receipts. Restore inserts cases
before their notifications and retains accepted receipt identities rather than
creating another delivery. The [notice witness](../../tests/postgres/m19NoticeIsolation.test.ts)
compares those four row sets after connected capture/restore and repeats the
restore against the same pristine baseline. No arbitrary table mapping or
target activation is added.

The finite connected profile includes subscription retry obligations and receipts,
recovery authorizations and token hashes, stock-wait cases, and their dunning
case/notification parents. It preserves frozen identity, retry state, expiry,
revocation, consumed authority and notification leases rather than restarting
those duties. These customer-linked payloads share the aggregate transfer limits
and existing erasure-coverage limit. Token hashes retain the authority of valid
bearers on the destination, so source retirement and exclusive target activation
remain mandatory host steps. Populated renewal transfer also needs the stock
profile's inventory/reservation entries; capture refuses absent profile entries
instead of filtering writer-created facts.

The [local handover witness](../../tests/postgres/runM14EffectHandover.ts)
combines the existing canonical graph/private-media transfer with three dispatch
processes and one actual [application process](../../tests/postgres/fixtures/m14ApplicationActor.ts).
Its [fixture composition](../../tests/postgres/m14ApplicationCohort.ts) uses the
existing review binding, restricted runtime, real raw HTTP/store operations and
natural media timer. Host configuration reads reuse the existing environment
boundary; the standalone synthetic provider receives its fixture control as an
explicit child argument. The independent [provider ledger](../../tests/postgres/fixtures/m14EffectProvider.mjs)
retains accepted effects when a response is lost; target G1 recovery must use
verified observations before ordinary dispatch resumes. The one unresolved
operation remains visible and fenced while the fourth declared duty can proceed.
Each child reserves an exact owned container name before Docker startup.
Cleanup resolves that name and checks its ID and owner/role labels even when
OCI startup fails before returning an ID; other names are not cleanup targets.
A passing run reports readiness only for that finite profile; contributor
guidance owns its opt-in invocation and retained proof requirements.

The finite fixture retires four exact processes plus their observed PostgreSQL
backends, then freezes its coordinator before final graph and full `objects/tmp`
capture. Network exclusion alone does not seal local file writers. Target
recovery and application composition wait for both canonical publications;
physical clones and restored claim tokens are not that boundary. The
[runtime owner](../../packages/core/docs/guide/how-to/operate/self-host.md#compose-the-host) defines the fixture's
resource retirement and host limits, and the
[data owner](DATA_AND_MIGRATIONS.md#compatible-data-transfer) preserves interrupted
state and lossless rows. It adds no production fencing API, role model, scheduler,
host framework or all-adopter writer-completeness guarantee.

The same executable accepts `--catch-up` for the local portable-to-portable
[journey composition](../../tests/postgres/m14ConnectedCatchup.ts). It uses
qualified-admin installations and a disposable preliminary generation while the
source changes. Its admitted media requests drain through the real runtime
before egress exclusion; a separate admitted partial body remains pending and
is copied exactly. The original H1/H2 crash-boundary mode remains unchanged.
Restricted M does not gain backend-inspection privileges: the already-held
fixture bootstrap administrator observes and retires the exact source backend
identities, then closes that pool. Final recapture opens a new bootstrap-principal
session configured read-only by default for capture/census and closes it before
target publication; this local superuser step does not qualify a restricted
source-capture login.
Interrupted snapshot export restarts its atomic capture;
interrupted database import rolls back and retries the same packet, with exact
replay. After the declared H1/H2 process/backend retirement and coordinator
freeze, a full recapture restores into a separate fresh inactive database and
media generation. The earlier generation is never patched or activated.
Complete row/file readback checks updated and new values and deleted absence;
source DB media references reconcile physical files and pending cleanup. Actual
customer/admin BFF handlers use native DB authorization and private file reads
under the anonymous, owner, other-customer and synthetic operator identities.
This is local handler and explicit host-authentication proof, not hosted OIDC
or adopter authentication qualification.

The fixture activation barrier requires source retirement, qualified DB and
object publication, serving access, bounded acquisition drain and reconciled
effect disposition. The preliminary activation attempt refuses and retains the
source as authority. Final takeover preserves active subscriptions, frozen
renewal terms, unsettled money and outstanding invoice/outbox/dispatch duties;
one uncertain dispatch remains fenced. The structured `journey` section of its
private `report.json` records per-table counts, object/partial counts, observed
installation identities, timings, refusals, rollback and takeover. Evidence is
kept under the invoking worktree's `.context/scratch`; cleanup still removes
only the run's owned resources. The opt-in `--managed-catch-up` mode prepends a
stock-PG17 managed-compatibility source to this local executable. It projects typed
obligations into a fresh qualified-admin PG16 source; the same H1/H2 portable
leg then reaches an independent PG16 target. The managed fixture ends its sole
writer/DDL lane before final read-only capture. Changed catalog and consent
rows, settled payment state and source-archive dispositions are checked against
both targets. Reconciled settlement details and expired completed keys remain
at the operator source and are absent from target data. This three-installation
journey keeps managed Storage empty. The separate
[managed Storage witness](../../tests/postgres/managedStorageTransfer.proof.ts)
projects the finite operator-only cohort through the existing object path into
one private filesystem store and onward into an independent second store.
It reuses the 8B descriptor/reader contract and existing copy function without
adding managed objects to this journey or repeating its row second leg.
This fixture establishes no hosted qualification, restricted managed source
capture login or adopter writer inventory. The required Vitest journey suite
exercises this managed first leg. The separate real-source runner repeats its
assertions on an owned pinned managed stack and runs the complete three-installation
journey once; the H1/H2 portable leg needs an already-local Node 24.24.0 image.
Hosted provider receipts are separate.
No CDC, generic upsert/delete engine or production activation coordinator is
introduced; this journey leaves capture/restore's finite table regions unchanged.

The executable's `--older-snapshot` mode composes that same finite native graph
with a [persisted recovery boundary](../../tests/postgres/m14OlderSnapshotRecovery.ts).
It drains and retires the media application, pauses three dispatches after their
real DB admission, and saves the DB packet and complete private media copy before
provider acceptance. It waits approximately 60 real seconds, then releases
acceptance, loses the acknowledgment and induces executor failure. For the
conservative RTO, unavailability starts earlier at planned application
retirement, before the snapshot.
Restore reloads those saved bytes; a later source census is diagnostic only.
The target remains inactive until publications, later privacy obligations,
authorization and authenticated effect reconciliation agree. Existing identity
erasure operations reapply a post-snapshot erasure and retained free-text
redaction before serving; earlier erasure receipts remain present. Full managed
source history is not transferred; it stays in the operator's source backup or
snapshot. Managed history-only source-archive recovery is a separate operator
boundary.

The retired old executor's exact identity cannot restart after transfer; the
new worker refuses before its recovery barrier opens. Two accepted effects are
recovered through the durable independent synthetic provider ledger, a late
authenticated delivery observation extends the cycle once, and one uncertain
dispatch remains visibly fenced while ordinary work executes and replays.
The private report records snapshot age and effective RPO in seconds from the
consistent pre-effect boundary to induced failure. RTO runs from the earlier
unavailability through restore, object publication, privacy, reconciliation,
authorization, serving and ordinary-job readback; this declared readiness allows
the named uncertain operation's refusal. Individual refusals have null RTO.
Counts, fixture bytes and human/access waits accompany the measured times.
These are declared-scope fixture measurements, not an SLO or hosted claim;
they establish no universal exactly-once guarantee. Code rollback does not
recover data.

The qualified runtime-completion witness uses the existing
[preparation binding](../../server/runtime/public-reference/m08FulfillmentBinding.ts)
and its role-free transaction lane for actual restricted-runtime context insert,
upsert and delete. The same four-case production composition exercises the review
adapters' confirm, moderation, delete preparation and revoke replay receipts.
Context key updates, neighboring dispatch deletion and receipt mutation refuse;
neither setup-owner facts nor a reference inventory substitutes for normal-runtime
command proof. The separately approved SQL changes only the finite grants described
by the [migration owner](../../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility), with no new
transfer API, runtime adapter, role compiler or installation executor.
The same qualified production composition now includes the separately approved
owner-path forward and checks its installed settings and restricted runtime and
restore behavior in both role modes. The transfer graph and API are unchanged.

That selected installation witness also exercises pooled request reads and
session-affine scheduler locks under the restricted runtime login. Real backend
switch/reset cases refuse before job execution and preserve another backend's
lock on a refused release. The [connection recipe](../../packages/core/docs/guide/how-to/operate/connect-postgresql.md#assign-connections-by-work)
owns those transport requirements; this local proof adds no source/target
transfer coverage, hosted qualification or writer-fencing guarantee.

The host-owned [native observation binding](../../server/adapters/postgres/fulfillmentObservationLifecycle.ts)
implements the existing G17 lookup/acceptance pair using native dispatch SQL.
Its caller must supply an already-verified observation with the exact shipment
UUID. Selected provider and supplied direct order/parcel/external identities
must agree. It rereads the current row before atomic ACK and preserves the
exact retained acceptance on replay. It creates no connection, grant, provider
request, absence inference or package export. Host verification, evidence
retention and transaction/login authority remain explicit caller duties.

The experimental Node-only
[`@openlup/platform/portability`](../../packages/platform/src/portability/index.ts)
entry moves bounded data through explicit host capabilities. It imports only its
own modules and Node built-ins; PostgreSQL and provider SDKs remain behind the
injected handles. It installs no route, worker, schema, role or effect authority.

[`copyTransferObjects`](../../packages/platform/src/portability/objects.ts)
requires an explicitly complete immutable/quiesced inventory, exact logical
versions, byte counts/digests, metadata, source identity and access mapping.
Reads distinguish absent, denied, unavailable, version and integrity conflicts.
A successful write is insufficient: target bytes and descriptor must match
before checkpoint. Resume recognizes the exact retained object after a lost
write ACK or checkpoint interruption and refuses a divergent existing key.
This first slice has no remote inventory traversal or live object-delta protocol.
The server [S3 transfer source](../../server/adapters/s3/transferObjectSource.ts)
adds bounded authenticated traversal and can reconcile it against an independently
read source-store reference snapshot. Matching principal-visible listings alone
do not establish completeness. The reference snapshot must account for pending,
partial and cleanup keys, and a fenced caller must retain all corresponding
business rows. The [filesystem media adapter](../../server/adapters/filesystem/orderReviewMediaTransferInventory.ts)
reconciles its final and partial files against those rows, including retained
observed bytes when a cleanup file remains present. Its staging entry
point builds a separate inactive generation and refuses a serving-root name
collision; the host still owns activation
after database and access reconciliation. Route probes exercise both actual customer
and operator serving handlers under anonymous, owner, other-customer and
operator identities, bind each route reference to the source row, and refuse
effective access changes or served-byte and observed content-type drift.
These finite source checks do not grant hosted bucket qualification or a whole
connected-store cutover.

The [private filesystem capability](../../packages/platform/src/portability/filesystemObjects.ts)
publishes bytes and metadata through exclusive files, fsync and one directory
rename. Its configured access label means process-owner-only reads through
0700 directories and 0600 single-link files; another access label refuses.
Publication and readback share a 256 KiB encoded-descriptor ceiling covering
admitted Unicode metadata and escaped identifiers; oversize encodings refuse
before publication.
Filesystem locations hash the JSON string encoding of each logical key, so
distinct admitted UTF-16 strings retain distinct identities before hashing.
Logical version/source lineage is retained separately from provider-native
versioning. The owner account/root must be exclusively controlled. Symlinks,
unsafe modes and hardlinks refuse rather than becoming absence. These checks
do not certify an S3 or managed-storage ACL.

[`captureCompatiblePostgresRows` and `restoreCompatiblePostgresRows`](../../packages/platform/src/portability/postgresRows.ts)
operate on a finite candidate table list through host-owned read-only
repeatable-read and atomic transaction handles. Source PostgreSQL JSON text is
transported unchanged, including bigint and timestamp precision. The host first
qualifies the canonical catalogue and login privileges; the packet's catalogue
label is binding input, not independent catalogue certification. Target locks,
column/type/primary-key comparison and refusal of **every** enabled user INSERT
trigger precede writes. Exact typed readback permits identical replay; a
different row or alternate unique-key collision refuses the whole transaction.
Referenced parents remain explicit prerequisites. There is no generic upsert,
deletion scan, identity relinking, ledger copy or permission change.

The [canonical PostgreSQL witness](../../tests/postgres/portabilityRows.test.ts)
compares entire supported rows in two disposable canonical clusters, retains
active subscriptions and frozen terms, and checks exact replay, precision,
conflict rollback and unchanged migration ledger/ACLs. It also copies in-flight
outbox state when no INSERT guard is installed; with the complete channel
catalogue it proves the generic utility refuses outbox restoration and leaves
the source state intact. The existing
[cold consumer](../../scripts/packages/platform-cold-consumer.ts) executes actual
private bytes and injected-row refusal without optional peers, then proves
renewal-term-line loss/recovery using installed artifacts. With the sized editor
installed, subscriptions and subscription events carry INSERT guards, and the
proof shows the generic utility's typed refusal for both.
Its outbox check proves identical replay on the earlier catalogue or typed
refusal when the channel INSERT guard is installed. With the complete 0.34.0
catalogue, outbox restoration needs the reference-source owner path; the generic
utility refuses it. These are finite selected-row proofs. Client-side query
fixtures prove translation only; complete-store effects depend on the separate
connected proof.

The [HTTP probe](../../packages/platform/test/payments/tpay/effectAuthority.test.ts)
uses the existing payment client and a local synthetic provider. It demonstrates
the cached-token pause race and provider-enforced rejection, accepted-before-ACK
readback and late observation. Its local generation model is not a cloned domain
database or hosted revocation certification. Full-store import, managed identity
mapping, consistent live catch-up and independently enforced old-executor fencing
remain [M14 obligations](plans/oss-m14-operations-portability.md), including the
[import-safe domain dependency](DATA_AND_MIGRATIONS.md#compatible-data-transfer).

## Normalized channel ingest

The channels module lives at existing Platform subpaths; see the
[package contract](PLATFORM_PACKAGE_REFERENCE.md#channels). Browser-safe
contracts/helpers remain separate from Node orchestration. Hosts inject the
existing order, payment, inventory, catalog-history and connection owners,
provider decoding and enablement. This module creates no second stock, payment,
fulfillment, communications or invoice engine. Retained paid debt uses original
first approval/qualification and locked physical facts; fresh catalog/listing
commercial decisions and outbound publication remain excluded. Portable source
capture/read/CAS and named physical refusal are distinct from managed full
normalized ingest. No installed export implies a mounted handler or an enabled
job, simulator or provider.

## Own-stack integration sample

Moved to [Add OpenLup to an existing application](../../packages/core/docs/guide/how-to/build/own-stack.md#choose-the-imports-and-ports).

Evidence (historical record, 2026-11-13):

The [own-stack catalog example](../../examples/own-stack/README.md) adds draft
authoring to a small application with its own Node HTTP routes and local
operator-session verifier. It composes the released catalog handler/store and
PostgreSQL data gateway through public exports; no starter is involved. The
application supplies its verified operator ID without email inference. Copy the
private, non-workspace example outside the monorepo and install its pinned
registry packages. Its HTTP/real-PostgreSQL witness checks a durable write,
conflict refusal and receipt replay. Runtime credentials and the local token stay
in a gitignored JSON configuration file outside the platform checkout, without
being passed as command-line values. The runner consumes that file on standard
input; the witness reads it from the application directory. A complete portable
catalogue and restricted
runtime login are explicit prerequisites; the local session and witness establish
no hosted-authentication or production qualification.
