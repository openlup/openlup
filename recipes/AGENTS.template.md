# OpenLup Provider Recipes — Agent & Author Guide

Status: self-contained orientation guide (promoted to `AGENTS.md` at repository root when `recipes/` splits via `git subtree split --prefix=recipes` into standalone `openlup/recipes`).

Provider Recipes are small, zero-SDK (or structurally injected), source-owned adapters that implement OpenLup's neutral Tier 1 domain ports and run directly inside an adopter's store (`owned/adapters/<domain>/<provider>`).

## Domain Orientation Matrix (1-Read Lookup)

| Domain | Tier 1 Port & Subpath | Conformance Runner & Mode | Shared Primitives (`@openlup/platform/adapter-kit`) | Canonical Exemplar | Starter Seam (`examples/neutral-store`) |
| --- | --- | --- | --- | --- | --- |
| `payments` | `PaymentAdapter` (`@openlup/platform/payments`, `/contracts`) | `runPaymentAdapterConformance` (`@openlup/platform/payments/testing`) | `createHardenedFetch`, `createOAuth2TokenManager`, `verifyHmacSha256` | `payments/adyen` | `owned/payment-rail.ts` (`createOwnedPaymentRail` / `ownedPaymentElement`) |
| `fulfillment` | `FulfillmentProviderAdapter` (`@openlup/platform/fulfillment`, `/contracts`) | `runFulfillmentAdapterConformance` (`@openlup/platform/fulfillment/testing`, `mode: "full"`) | `createHardenedFetch`, `createOAuth2TokenManager`, `verifyHardenedStandardWebhook` | `fulfillment/amazon-mcf` | `owned/fulfillment-adapter.ts` (`createOwnedFulfillmentRegistry`) |
| `shipping` | `CarrierRateAdapter` (`@openlup/platform/shipping`, `/contracts`) | `runShippingRateAdapterConformance` (`@openlup/platform/shipping/testing`) | `createHardenedFetch`, `createOAuth2TokenManager`, `createRetryAfterCooldown` | `shipping/easypost` | `owned/quote-shipping.ts` (`createQuoteShipping`) |
| `tax` | `TaxCalculationPort` (`@openlup/platform/tax`, `/contracts`) | `runTaxAdapterConformance` (`@openlup/platform/tax`) | `createHardenedFetch` | `tax/avalara` | `owned/tax-adapter.ts` (`createOwnedTaxAdapter`) |
| `communications` | `EmailTransport` (`@openlup/platform/communications`, `/contracts`) | `runCommunicationsAdapterConformance` (`@openlup/platform/communications/testing`, `mode: "full"`) | `createHardenedFetch`, `verifyHmacSha256` | `communications/postmark` | `owned/email-transport.ts` (`createOwnedEmailTransport`) |
| `accounting` | `AccountingLedgerExportPort` (`@openlup/platform/accounting`, `/contracts`) | `runAccountingAdapterConformance` (`@openlup/platform/accounting/testing`, `mode: "full"`) | `createHardenedFetch`, `createOAuth2TokenManager` | `accounting/quickbooks-online` | `owned/accounting-exporter.ts` (`createOwnedAccountingExporter`) |
| `observability` | `TelemetryPort` (`@openlup/platform/observability`, `/contracts`) | `runTelemetryAdapterConformance` (`@openlup/platform/observability/testing`) | `createHardenedFetch`, `createRetryAfterCooldown` | `observability/axiom` | `owned/observability-sink.ts` (`createOwnedObservabilitySink`) |
| `channels` | `SalesChannelAdapter` (`@openlup/platform/channels`, `/contracts`) | `runChannelAdapterConformance` (`@openlup/platform/channels/testing`, `mode: "full"`) | `createHardenedFetch`, `verifyHmacSha256` | `channels/shopify` | `owned/sales-channels.ts` (`createOwnedSalesChannel`) |

## Non-Negotiable Isolation & Quality Rules

1. **Public Imports Only:** Import ONLY declared public exports of `@openlup/core`, `@openlup/platform` (including `@openlup/platform/adapter-kit` and `@openlup/platform/recipe-guardrails`), `@openlup/outbox`, Node built-ins (in `server/` and `tests/` only), and relative modules inside your own `<domain>/<provider>/` directory.
2. **Zero Ambient I/O:** No ambient environment reads, no `node:process`, and no ambient `fetch(`. Always inject `fetchImpl` (or a structural client), credentials, and `clock`, and pass `redirect: "error"` on outbound HTTP requests.
3. **Browser Separation:** Never import `node:*` or `../server` inside `browser/`. Declare every browser origin in `browser/csp.json` (strict HTTPS origins only; `frame-ancestors`, `base-uri`, and `form-action` are immutable host policy) and set `secret: false` on every `credentials` entry with `target: "browser"`.
4. **Single-Source Schema & Manifest v1.1:** Validate `recipe.json` (and `browser/csp.json` when present) using `validateRecipeManifest` / `validateRecipeCspManifest` from `@openlup/platform/recipe-guardrails`. Populate `wiring`, `credentials`, `capabilityTags`, and `providerApiVersion`, and keep `staticCapabilities` strictly equal to the runtime static projection.
5. **4-Stage Proof Standard:**
   - **Stage 1:** Cold-import zero-I/O check + zero-I/O refusal checks.
   - **Stage 2:** Official domain conformance runner + secret/PII canaries (raw + URL-encoded) + planted-defect negative controls (including rejecting unknown non-`x-*` top-level manifest keys).
   - **Stage 3:** Real-flow Mount Proof (`<recipe>/tests/mount-proof.test.ts`) + negative control proving unmounting fails.
   - **Stage 4:** Explicit sandbox checklist in `LIVE_QUALIFICATION.md` (offline proofs never claim live readiness).

## 5-Command Author Loop

```bash
# 1. Scaffold a new recipe (or clone the domain's canonical exemplar above)
npx --no -- openlup recipe scaffold --domain <domain> --provider <provider>

# 2. Strict TypeScript check
npx --no -- tsc -p recipes/tsconfig.json --noEmit

# 3. Offline Stages 1–3 tests
npx vitest run recipes/<domain>/<provider>/tests/

# 4. Deterministic index & SHA-256 digest verification
node --experimental-strip-types recipes/scripts/generate-index.ts --check

# 5. Static isolation guardrails
npx --no -- ast-grep scan --error=no-suppress-all --error=unused-suppression
npx --no -- eslint recipes/<domain>/<provider>/
```
