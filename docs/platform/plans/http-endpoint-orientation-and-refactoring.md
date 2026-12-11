# HTTP endpoint orientation and refactoring

Status: 2026-12-11 implementation plan. Wave 1 has two dependent delivery
slices. Waves 2–4 are proposed follow-up work.

The starting audit used source revision `96facfe96`. The neutral starter
declared 79 actions, with 75 verified in at least one successful scenario
against local PostgreSQL 16. The four remaining actions returned refusals.
The default public reference served a health endpoint and no business BFF
routes. These observations describe the audited source and local installation.

## Wave 1 — Repository orientation

Give a contributor with a route or operation name a direct path to its purpose,
host, activation requirements, implementation and witness. Put the
[HTTP endpoint catalogue](../HTTP_ENDPOINTS.md) one link away from the
[source map](../SOURCE_MAP.md), [self-hosting guide](../RUNTIME_AND_SELF_HOSTING.md)
and [starter](../../../examples/neutral-store/README.md).

### First slice — Catalogue and drift check

- Generate action and route rows from the startup and declaration sources for
  the reference profiles, starter and source entrypoints. Keep short purpose
  notes and installation conditions in the catalogue's documentation inputs.
  List adopter-supplied routes as open-ended where the host accepts them.
- Explain the distinction between declared, bound, permitted and tested.
  Document `application.status` as a report on bindings. Explain the estimated
  quote that preview can return with `bound: false` and the optional path for
  store-owned operations.
- Use direct page lookup and source links to find named routes and actions.
  Add the generated catalogue to the existing documentation check.

Acceptance: links for `/healthz`, `/api/cron/subscription-sweep`,
`operator.hold`, `offer.validate`, `tracking.read` and
`/api/bff/admin/platform/pipeline` identify their owner, activation and
verification boundary. The generation check catches an out-of-date inventory.
The candidate diff preserves all runtime source, schemas and HTTP behavior.
The documentation owner is the endpoint catalogue. Runtime owners retain
authority over route declarations and grants. This wave has documentation and
tooling risk only.

### Second slice — Checkout search

After the catalogue slice lands, extend `openlup-context repo search` to
resolve exact route paths and action names through the same inventory and owner
paths. Exercise the six acceptance lookups above and provider entrypoint paths.
The checkout search change retains the existing command and general search
behavior for other queries.

## Wave 2 — Remove repeated work within requests

- Measure and avoid unnecessary customer session resolution for the public,
  actor-independent `storefront.catalogue` operation. Compare response and
  database call count with and without a customer cookie. Preserve fresh
  checks for caller-dependent operations.
- Reuse the valid cart parse and eliminate repeated request-schema validation
  where the input is unchanged in `offer.validate` and `checkout.create`.
  Preserve refusal precedence, older request shapes, tax rules and replay.

Acceptance: compare the same local workload before and after the change.
Check response equivalence, authority, actual database call counts and
checkout refusal and replay cases.

## Wave 3 — Reduce account and payment-status read costs

- Measure session, profile, renewal, offer, editor and event work in
  `account.read`. Remove duplicate reads and determine whether an offer
  request needs the full account projection. Preserve authorization and
  transaction boundaries.
- Measure sequential HTTP calls when the payment screen first loads,
  resumes, polls and recovers. If the sequence is material, assemble one
  coherent read on the host. Preserve links between token, order and attempt,
  refusal precedence and concurrent transition behavior.

Acceptance: compare query and request counts for representative states.
Exercise concurrent changes, expiration and an attempt changing during a read.

## Wave 4 — Compatibility and dormant routes

- Identify consumers of the older `action: simulate` variants on
  `checkout.payment` and `checkout.recovery`. Prefer the dedicated simulation
  actions for new callers and document any retirement decision.
- Determine the intended supported status of `tracking.read`,
  `research.submit`, `ingest.submit` and `unsubscribe.apply`. Find bindings
  and consumers of dormant handlers before moving or retiring source files.
- Resolve whether the operations reference should expose the admin pipeline
  read. Its public policy currently blocks it. If authorized to expose it,
  prove admin success, caller refusal and exclusion from the default reference.

Acceptance: identify the owner, consumers, route status and compatibility
disposition of every change and update the Wave 1 catalogue.
