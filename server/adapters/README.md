# Server Execution Adapters

The accounting managed adapter uses the pinned seller-policy request and claim
wrappers. Host code supplies a seller revision before leasing; unknown or absent
selection refuses without an RPC. Claims retain the wrapper-returned seller and
revision. The unscoped correction wrapper cannot serve order-scoped execution.
Managed order-status reversals use the seller request wrapper with the original
order identity, reason and payload. Its incumbent result is returned unchanged;
new correction eligibility is recorded under the same SQL operation. Replay
identity conflicts surface as the existing typed control conflict.

Status: source-of-truth

`server/adapters` contains execution adapters that implement provider-neutral
domain ports. Adapters translate domain intent into a provider operation or
simulator/noop operation while keeping domain services provider-agnostic.

Provider names in this directory are current implementation choices. New docs
and interfaces should describe the reusable capability first, then name the
current adapter only as an implementation detail. The neutral surface map lives
in [Architecture and extension boundaries](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md).

## Opt-in reference market composition

[Reference company rules](market-packs/referenceCompanyIdentityRules.ts) re-export
the existing domain service's identifier/name policy and build the strict host
schema bundle with the package rules seam. [Provider selection](market-packs/referenceCompanyIdentityProviders.ts)
accepts explicit constructed ports and preserves current order and exception
mapping; configuration/environment reading and HTTP remain with their owners.
The [address bundle](market-packs/referenceAddressCanon.ts) reuses existing
schemas and normalizer without changing SQL, query or mapping behavior.
The [source recipe](market-packs/marketRecipe.ts) combines explicit language,
settlement configuration and providers, with an optional directory. It exposes
manual/unsupported service outcomes and [offline examples](market-packs/companyIdentityExamples.ts)
without installing routes, translations, ambient state or new providers.
There is one package handler cache owner; rule/provider identity does not isolate
cache entries between compositions. This recipe claims no concurrent cache
partitioning or live directory/registry qualification.

## PostgreSQL domain bindings

Most modules under [`postgres/`](postgres/) implement domain persistence and
control-plane ports: they read or write existing application rows, map query
results, and preserve the caller's transaction and replay boundary. Examples
include catalogue reads, commerce/order stores, customer and subscription
operations, payment truth, outbox delivery, and job-run ledger bindings. Their
query/building and executor surfaces do not by themselves establish an
installation, role graph, database-wide compatibility or a connected-store
transfer. The migration-runner and qualified-session files have the narrower
installer owner below; connected-store capture/restore has the separate
transfer owner. The fixed [RDS role inventory](../../packages/platform/src/migrations/rdsControlRoles.ts) is
shared by recipe freshness and RDS-scoped installation admission. It is
installation data under the narrower installer contract below; the names alone
grant no authority.

Acquisition case, research evidence and partner acquisition PostgreSQL adapters
delegate through thin re-exports to `@openlup/platform/marketing/server/postgres`. Runtime bindings retain
lazy adapter imports after bundle and connection guards, host environment
selection and pool-close ownership. Handler imports from the separate
`@openlup/platform/marketing/server` entry do not load the optional `pg` peer.
Schemas/DTOs use the browser marketing entries; server-only structural command
types preserve the historical adapter's submit/transition signatures. Retired
admission schemas and terminal route factories stay application-owned. SQL text,
argument order, result parsing, role selection, replay and pool handling are
unchanged. Package tests own the adapter assertions; the real PostgreSQL witness
connects through a login granted only `platform_acquisition_runtime` membership.
The partner reference binding also reaches the installed factory through its
actual three-file public host closure in the shared cold-consumer native fixture.
It preserves default selection, trimmed-URL cache, close/reopen and original
persisted replay; this fixture uses its existing owner and adds no privilege
qualification. [Partners](../../src/domains/partners/README.md#store-and-host-ownership)
owns the richer source contracts and unchanged BFF/auth/drain boundaries.

The managed source extractor in this directory is also a
transfer adapter: it reads a bounded source snapshot and emits a finite typed
canonical projection, rather than serving a normal request or adding a
provider connection.
Its managed Storage projection accepts explicitly selected existing S3 sources
for bytes; the SQL snapshot independently names the object rows. The retained
transfer section below owns the finite cohort and destination limits.

Its channel exception is limited to three exact dormant installation
registrations. It checks all five row columns, including a common finite
PostgreSQL installation timestamp, and emits only their installation-history
census. No registration or channel business row enters the typed projection;
empty baseline metadata keeps its original unsupported-empty disposition.
Unknown or drifted registrations and nonempty channel relations refuse.

The native bundle admin write binding now uses a factory re-export from
`@openlup/platform/catalog`. The package preserves its per-operation pooled,
role-free transaction and shared managed/native argument and error translation.
The reference authorization and response mapper still own the served boundary;
this relocation is not installation or actor-kind qualification.

## Restricted PostgreSQL installation binding

The [migration runner binding](postgres/migrationRunner.ts) explicitly selects
the `qualified-admin` fresh generation for a PostgreSQL 16 database owner that
is not a superuser. The [session admission](postgres/qualifiedInstall.ts) checks
the real migration session, exact ledger prefix and protected role graph before
normalizing declared names into either fixed mode-specific inventory. A host may
declare a finite trusted control-plane role inventory for a non-superuser
bootstrap login with CREATEROLE and CREATEDB and a provider-role membership.
Only an explicit `target: "rds"`, `layout: "serial-cluster"` selection permits
provider authority without elevated flags through declared `rds_superuser`
membership. Every other declared name requires an elevated flag, including the
other seven stock roles. The fixed eight-role inventory is shared with recipe
freshness; declaring other names does not widen it. Only predefined-role edges
whose member and grantor
are both declared stock RDS roles are excluded from normalized inventory in
that mode. Separately, an explicit `target: "render"`, `layout: "managed-pg16"`
selection requires a declared subset of `renderControlRoles` containing
`postgres` (OID 10) and admits Render's direct non-superuser
`CREATEROLE`/`CREATEDB` bootstrap login, its stock `pg_monitor` grant to
`datadog` (without `ADMIN OPTION`), PostgreSQL 16 `CREATEROLE` admin-only edges
for the migration, runtime and operator logins (never `restoreLogin`), and
Render's stock `postgres`-owned default privileges (with exact `pg_trgm`
default-ACL normalization) while keeping the pinned inventory digest unchanged.
Other selections retain their existing elevation and graph checks.
An edge into an application principal still refuses. The actual role
flags and graph are checked before normalization. It reuses
the existing package executor, advisory lock, per-unit transaction and final
inventory comparison. Installer-managed M creates the six fixed groups;
operator-provisioned M receives declared ADMIN edges without CREATEROLE. M is
a trusted administrator retaining those ADMIN edges; the runtime and restore
logins remain restricted nonowners. Local role emulation does not qualify a
hosted endpoint.

## Native retained-store transfer preparation

The native profile also carries offer-policy installation marking and its separate
audited baseline as authoritative data. Restore reconciles the actual pristine
marking row, preserves the source audit timestamps/fingerprint and restores the
baseline after subscriptions. It never recaptures or converts a positive baseline
to zero. The INSERT guard still validates zero provenance on restore; see the
[native input owner](../../docs/platform/DATA_AND_MIGRATIONS.md#native-offer-policy-inputs).


The finite native profile includes open and accepted `subscription_quote_previews`.
Capture retains their request, quote, totals and acceptance references under the
existing cumulative row/byte limits. Restore inserts clients, subscriptions and
subscription events before previews, preserving the accepted event foreign key.
The [connected-store witness](../../tests/postgres/connectedStoreTransfer.test.ts)
compares both preview states and repeats restore without changing their identity.
These linked pricing records share the profile's existing erasure-coverage limit.

Native owner capture carries restricted, customer-linked cancellation feedback.
Restore places each feedback row after its cancellation event and preserves the
original reason code and timestamp. The cancellation receipt transfers through
its existing path. Use owner full-store transfer for these rows. The public
compatible-row utility and managed transfer profile exclude them.

Apply the native forward before binding a feedback writer. The qualified runtime
inherits routine execution through `service_role`. For a separately bound native
runtime, grant EXECUTE on
`public.subscription_cancel_feedback_submit(uuid,uuid,text,boolean)` and keep
direct table access owner-only. A missing forward or routine grant affects
feedback submission independently of cancellation. The adopter owns its
feedback retention policy and any subject export or deletion. Resolve subjects
through the cancellation event's subscription. Feedback stores one reason code
per event and has no free-text field.

The finite profile also carries `fulfillment_parcel_contacts`: private parcel
recipient/email/phone, address/instructions and delivery selection/pickup point,
plus payload-free erasure markers. Restore places these rows after their client
and parcel parents. The [fulfillment privacy contributor](../runtime/auth/privacyBinding.ts)
owns their subject export and payload erasure in the identity transaction. The
private contact witness verifies full row preservation and restore replay;
ordinary commerce reads and dispatch evidence do not expose these payloads.

Native destination transfer includes commerce_destinations (full immutable postal addresses and contact phone numbers), commerce_destination_bindings (scoped owner/destination references),
subscription_command_receipts and the support command/audit ledgers. Restore
parents precede documents/bindings and ledger actors. Owner snapshot authority,
writer exclusion, unknown-table refusal, PostgreSQL row encoding and cumulative
row/byte limits remain required. Both address relations have table-specific
limit and filtered-login witnesses. Reference strings may identify people; use
opaque values. This retained transfer is not address privacy export or erasure;
no such path exists yet for those address relations. Sensitive streams include
both the address and private parcel contact tables.

The experimental [source capture](postgres/connectedStoreCapture.ts) and
[target restore](postgres/connectedStoreRestore.ts) compose one finite native
profile for explicitly selected qualified PostgreSQL 16 installations with a
restore binding. The earlier finite native witness passed with two owned
`qualified-v2` installations and actual restricted runtime media access;
the earlier 90-unit attempt stopped during source runtime media confirmation.
The fixed selected graph preserves PostgreSQL JSON text, including bigint and
timestamp precision. Order restore places both recovery roots and immediate
predecessors before their children without rewriting row text. Cycles and lineage
parents absent from the captured set refuse with `target_conflict`. Capture observes one actual read-only repeatable-read
transaction and checks all non-system user schemas. Capture sets local
`row_security=off` in that snapshot so a login whose reads would be filtered
refuses rather than exporting apparently empty tables. The caller supplies a
login exempt from row security for the selected relations. Unknown nonempty business
tables, including acquisition-private business data, refuse rather than being
omitted. Migration history and the private installation key have separate count-only
`target-migration-history` and `new-target-installation-key` dispositions; neither is copied. The key payload is never read,
hashed or logged by transfer.
The `acquisition_private.address_references` registry contributes only its row count to
the census with disposition `target-address-references`; no registry rows, references or columns are exported. Restore keeps
the target installation's own registry without comparing its count to the source.
`public.payment_capture_time_test_qualification` contributes only relation, owner and row count under
`target-payment-qualification`. The row attests to an installation's payment configuration and contains no customer data.
A restore that imports payment data clears the target qualification in the import transaction. The Payments owner requalifies
the target provider, credential account and signed source path after reviewing the imported population. An exact retry preserves
any target qualification recorded since the first restore. Signed captures require
the bound event account and source path. Readback diagnostics require the provider and credential account on the bound applied run.
Before connecting, restore rejects extra census fields, invalid counts and
dispositions that do not match the relation; unsupported relations must have a zero count.
Acquisition cases, history and all other nonempty private relations still refuse.

`public.customer_identity_challenges` is intentionally not carried: its single-use,
short-lived token hashes are live authorization state; customers sign in again after restore.
Census reports only relation, owner, row count and `intentionally-not-carried`, even when empty.
Restore accepts any digit count for this relation and validates its disposition before connecting.
Capture never reads, hashes or transports challenge columns; unregistered nonempty outside-profile
relations still refuse, and the carried table set is unchanged. Restore requires a pristine
target with no challenges and never clears an active target's authorization state.
The [joined native proofs](../../tests/postgres/storeJourneyTransfer.test.ts) use intake-empty
fixtures, real restricted-runtime commands and exact public-row comparisons after restore.
They cover guest checkout/sign-in, destinations and purchase holds, consent choices,
renewal execution with terminal replay, a late delivery after restore that extends the restored schedule, and captured paid/dunning dispatch without duplicate effects.
The challenge registry remains `block`; owner-access absorption classification matches both stores.
Restricted-runtime absorption count reads remain a documented pre-existing limit; availability is not claimed.

Native checkout draft receipts are included in this finite profile. Their order
and client UUIDs are preserved by native restore, so the stored SQL fingerprint
and response order reference remain consistent without a JavaScript rewrite.
Creation timestamps retain PostgreSQL microseconds. Idempotency keys,
fingerprints and response payloads are customer-linked order data: opaque host
context is carried with the same privacy boundary as the order's quote/draft
metadata, not scrubbed into nonpersonal telemetry. The existing owner-only
capture/restore path and row/byte limits apply; no runtime or browser grant is
added. A fresh-process checkout replay after restore returns the same order.
The exact-set guard expects the receipt table even when empty.

The purchase-hold draft adds observed current stock, reservation headers/lines
and purchase command receipts, plus aggregate compensation history and provisional
activation state, to the fixed capture and ordered restore lists.
Headers follow their order and renewal-operation parents; lines follow headers.
Receipts preserve exact PostgreSQL command/result JSON, including arbitrary
metadata that may contain personal data. Existing whole-packet row/byte bounds,
owner-only snapshot/restore authority, unknown-table refusal and target-writer
exclusion still apply; the transfer read covers these six additions. A focused
real-PostgreSQL witness checks unchanged rows, matching replay after restore,
changed-input refusal and table-specific bounded capture for activation,
compensation and command receipts. Restored cancellation replays its original
answer and preserves released holds. This is local draft evidence, not a
whole purchase-journey or hosted qualification claim.

Ordinary outbox rows use this pinned owner insertion path while the generic
compatible-row importer keeps its INSERT-trigger refusal. The exact
`channel_purchase_outbox_guard` name is admitted under the existing qualified
catalogue pins. Protected channel source, line and page event types still refuse
with `unsupported_table` before INSERT, independent of the active owner role.
A refusal rolls back earlier imported rows in the same transaction.

The fixed profile now includes the existing native catalog, price-list and
subscription-line rows needed by retained subscription terms, plus recipient
consent, native send/observation and queued communication-sync rows. Restore
checks their exact column shapes and pristine target rows under its existing
lock, inserts catalog parents before line references, resolves a populated
product primary-SKU reference after its SKU exists, sends before observations,
and sync state after its outbox work, then includes them in replay and the final
whole-table census. The profile still refuses other nonempty tables.

The authoritative `catalog_draft_heads`, `catalog_draft_revisions`,
`catalog_draft_command_receipts` and `catalog_draft_sku_reservations` retain
abandoned heads, historical revisions and replay identities in their
[documented restore order](../../docs/platform/DATA_AND_MIGRATIONS.md#compatible-data-transfer).

`catalog_product_document_revisions` is carried with its immutable row text.
Restore stages both product pointers to null, inserts revisions after their
products, then installs each current-revision pointer while the primary-SKU
pointer is still staged. Each guarded update preserves every other product
field and requires exactly one row; the foreign key requires the revision to
belong to that product. The existing primary-SKU update follows SKU insertion.

The profile carries `catalog_sku_identifiers` after their SKUs,
`subscription_price_policy_revisions` after their price lists, and
`commerce_promotion_definitions` before order adjustments. Closed and open
price-policy intervals are inserted unchanged under the existing READ COMMITTED
transaction and overlap guard. Promotion definitions retain their active flag
and database-computed fingerprint; all three relations participate in exact
row comparison and replay.
Promotion claims restore after definitions, clients, orders, items and
adjustments; claim events follow claims. Reserved and redeemed states, expiry
and keyed transition history remain unchanged, preserving per-customer
redemption limits. The status-update and item-mutation triggers stay enabled;
restoring paid orders uses INSERT and does not generate another transition.

The profile also carries account consent events (requested/effective
choice, actor/client and recipient fingerprint, copy/source/reason, route/client
attribution, capture times and work ID) and their singleton sync-target row.
Events restore after outbox parents. Existing preference/revision events,
evaluator consents and native sync state remain included. Consent history and
attribution count toward the same row and byte limits; exceeding either refuses
the whole capture rather than dropping history. Packets contain personal data
and need the operator's existing access, retention and erasure controls.

Locally committed withdrawals can have no work ID when sync was unavailable;
those null receipts restore unchanged and replay never creates deferred work
or reapplies an old denial. This transfer does not add an erasure path for
consent history. Hosts should use opaque references because reference fields
and keys can contain identifying strings.

The sync-target binding/provider names and enabled flag carry over exactly for
same-store continuity; this table contains no credentials or endpoint. Existing
queued work already retains these logical targets. The new database starts with
an empty target table and stays inactive under host control; transfer does not
activate dispatchers or reconfigure external credentials. A conflicting nonempty
target is refused rather than overwritten. Changing providers remains a trusted
operator action after transfer.

The native notice binding also retains existing dunning cases and notifications,
the reminder ledger and transactional delivery receipts. These are finite owned
tables, with cases restored before notification references; accepted delivery
receipts keep their original keys and evidence. The
[notice suite](../../tests/postgres/m19NoticeIsolation.test.ts) captures native
writer output and compares all four row sets after restore, then proves exact
restore replay. No new privilege, generic table importer or delivery is added by
this transfer path.

The native profile also carries purchase-renewal attachments, method-state
history, current method state and their activation lineage. Attachments preserve pending duties and the
exact purchase facts used for renewal snapshots: authorization and nullable payer
account references, method/evidence references, acquisition reference, catalog
lines/prices, template, cadence and stock source. Current method state carries
health, activation-gap status and nullable method/evidence references. Event
input carries the expected/new health and method/evidence references; the event
key may also be supplied by the host. Activation lineage keeps order/customer/
subscription IDs, cadence, activation state/times, replay keys and the payment
fingerprint needed to correlate a future renewal or complete a pending duty.
These are customer-linked payment metadata.
Hosts should use opaque references because these fields can hold identifying
strings. These tables have no privacy-lifecycle erasure path yet.
The writer restricts the settlement channel to sandbox and bounds the fields;
it does not enforce synthetic or nonpersonal reference contents. Transfer keeps
those values unredacted for durable replay, inside the existing host-controlled
snapshot and retention/erasure boundary. The same aggregate row and byte limits
include these rows, and restore retains its 10,000-row/64-MiB cap. No credential
or personal-data exclusion is inferred from the sandbox label. This native
profile addition does not qualify managed-subscription lifecycle carry.

Retry transfer additionally retains `subscription_retry_obligations` (frozen
cycle, retry rung, state, case and payment/order bindings),
`subscription_retry_receipts` (immutable failure, preparation, schedule and
recovery inputs/results), `subscription_retry_recovery_authorizations` (token,
method/evidence, rung and consumption linkage), `commerce_checkout_recovery_tokens`
(hash, owner, expiry and revocation), and `subscription_stock_wait_cases` (frozen
basket, deficits, reservation/recovery bindings and notice state). Snapshots,
method/evidence references, event keys and failure text may identify customers;
these rows share the existing aggregate limits and erasure-coverage limit.
Retry polling deadlines and queue turns are rebuildable scheduler state. The
transfer reports their counts and reconstructs scheduling from the retained
obligations and immutable preparation receipts on the target.
Token hashes are verifier records, not raw bearer tokens. Retaining them preserves
the authority of an unexpired, unrevoked bearer on the destination; neither expiry
nor revocation resets. Source retirement and exclusive target activation remain
host obligations. No raw bearer, signing key or installation secret is copied.
The dunning-case/notice parents are included. The profile also retains
`commerce_order_draft_receipts`: the order link, idempotency key, request hash and
saved response, including the entire quote snapshot. There is no separate raw
request-body column, but that quote can hold addresses, contact details or other
host fields; opaque references and the same transfer limits and erasure limit
apply. `fulfillment_stock_operations` retains the stock writer's idempotency key,
fingerprint, source key, SKU and creation time. It has no address/contact body,
but free-form keys can identify people; the same limits apply. The remaining
inventory history requires its finite transfer entries before the joined journey
is transferable.

The sandbox payment companions `payment_simulator_attempts` and
`payment_simulator_observations` travel with payment truth, including
`payment_truth_events.review_required_at`. Restore stages an attempt's state as
`dispatched` and its observation pointer as null, inserts observations, then
restores both captured values before the locked transaction's exact final census.
This satisfies the immediate cyclic references and state CHECK without disabling
constraints or exposing intermediate state. Inactive attempt history, unresolved
fences and terminal review facts remain part of the restored store.

These tables contain linkable order/attempt identities, opaque request/event keys,
fingerprints, timestamps, synthetic method references and synthetic outcomes.
The bounded writers expose no payer-contact or raw-payload column/argument;
method facts accept exactly five named keys and sandbox-prefixed references.
Reference/key strings are not a general personal-data scrubber: the host must not
embed contact details or secrets in them. Treat these rows as personal data under
the transfer's existing operator access, retention and erasure responsibilities.
The existing 10,000-row and 64-MiB transfer ceilings include both tables; capture
also checks the caller's lower row/byte limits. This adds no transfer budget.

The host supplies the actual migration owner connection, a freshly installed
inactive target and its pristine capture, and excludes every source and target
writer. The connected observation uses ordinary-session database incarnation
facts: postmaster start time, server address/port and database OID, with the
database name checked separately. A restart requires a new pristine target
capture. The host still supplies distinct source and target installations;
the observed identity is a refusal check, not independent host attestation.
Restricted M may temporarily reacquire acquisition-owner inheritance for the
read-only capture census, then seal it. Restore temporarily inherits that owner
and the retained-import owner transactionally after checking the sealed
catalogue, then seals both edges before final catalogue comparison. Pristine-row
equality is a precondition inside the target transaction, not independent
freshness evidence.
Restore requires the target's exact current qualified inventory. An inventory
mismatch refuses with `schema_conflict`. The remedy is
`capture the source and restore it with the same OpenLup version on a pristine target of the same profile; upgrade the source within its installed profile first if it is older`.
If no such target can be provisioned, connected-store restore is unavailable for that pair.
The target rechecks the selected canonical catalogue and ledger. Its
paths, checksums and positions follow the selected manifest.
Restore locks tables, uses the existing retained client/cycle routines and
compatible-row admission,
and restores exactly seven factory settings tables. It preserves deferred
constraints and source alignment policy last. A named historical hold-trigger
correction removes only the fully checked notification inserted in that
transaction when its deterministic source notification was already pruned.
The [explicit connected-native trigger decision](../../docs/platform/plans/oss-m14-existing-store-transfer.md#connected-native-candidate-explicit-trigger-boundary-2026-10-28)
bounds the historical triggers separately from the generic transport,
which still refuses every enabled user INSERT trigger. Classic subscriptions and
their events use the locked owner path for the offer-binding triggers; sized
bindings refuse before target data writes. Complete qualified
definitions, functions and roles are checked after table locks and before import;
a known name alone never establishes safe behavior. A retained source event or
pre-existing target obligation is ineligible for compensation.
Every other row delta rolls back. Restore login privileges, trigger definitions,
grants and migration history remain unchanged.

The [managed source extractor](postgres/connectedManagedRetained.ts) inventories
one disposable managed PostgreSQL snapshot across non-system schemas, selecting
Auth identity metadata without credentials. A capture login that row security
would filter refuses. Its finite typed projection maps
eligible business obligations into the existing connected restore packet.
For legacy catalogue products, only absent `type_key` and `type_version`
columns default to NULL. A source-supplied value, including NULL, is preserved;
other missing target columns retain the generic `schema_conflict` refusal.
The native complete-reference check and installed-version FK remain enforced
when the projected packet is restored.
The pinned managed source has no package-editor composition constraint; carried
subscriptions project the target's nullable `composition_constraint` as NULL
and `configured_offer_version` as `classic`.
Full managed audit and business history remains in the operator's source
backup or snapshot, under the operator's own access, retention and erasure
controls. The existing `retained-history` disposition records history with no
target obligation; no private row-history object or managed history manifest
is produced. Reconciled provider settlement rows and completed source
idempotency receipts after expiry remain in that archive; the operator waits
until outstanding idempotency windows expire and quiesces in-flight checkouts,
then captures. Provider payment identifiers of settled payments are carried
with the typed payment; provider reference rows of settled or terminal unpaid
payments and their raw payloads stay in the operator archive. Carried settled
transitions receive `invoicing_cutover` rows, so restored history opens no new
document duty, and carried fulfilment work can open one only when its shipment
later hands off. Issue every owed first invoice before capture, because a carried
paid order will not open one on the target. A terminal checkout reminder keeps
only its key on the carried unpaid order; this is the one source key that stays
active. Carried subscriptions stay at static delivery admission `blocked`.
Renewals of carried subscriptions stay unsupported until a later subscription
lifecycle carry, so keep the renewal job off for them. A subscription with more
than one line refuses. A number on a carried relation that a double cannot hold
refuses, including one in a column that is not carried; a JSON number's trailing
zeros are not kept. Free-form JSON (order metadata, event and outbox payloads) is
copied as the source holds it, including source IDs, so complete any source
erasure first. A product with allergens set refuses, because the target catalogue
has no allergen column. Product name, description, ingredients and marketing
content are carried. Other product and SKU content columns, and order tax and net
breakdowns, stay in the operator's archive. A repeated provider event for a carried
settled payment is refused as already settled, and one for an archived checkout has
no target payment to match, so let provider windows close before capture. Carried
pending work waits until the target composition has its handler. Restore refuses a
packet over 10,000 rows or 64 MiB, counting the target's own factory rows. The
capture's census counts rows per relation, not per row class. The capture is
qualified only for a source on the pinned managed baseline: a missing carried
relation or a removed column refuses, but an added or retyped column is not
detected, so requalify the transfer after any later source migration.
Any managed invoice row refuses, including issued invoices, so a source with invoice
rows cannot transfer yet. A starter-pack marker, a synthetic test subscription, a
quote line that disagrees with its price agreement and an order item with no SKU also
refuse. Other settlement or idempotency
states refuse. Standard nonpublic managed Storage buckets,
including empty buckets, admit no policies except those whose role set is
exactly `{service_role}`; both Storage relations must have row security enabled.
They use the existing object path and private filesystem
destination. Local S3 probes corroborate bytes and access only; an S3 destination
store is a separate contract. Other active Storage semantics refuse. Unknown
nonempty relations and source state that the typed path cannot carry also
refuse before restore. This local adapter does not prove provider service access
or complete managed activation.

The [managed identity mapper](postgres/connectedStoreRestore.ts) translates an
explicitly evidenced issuer/subject binding, customer references, human operator
membership and the native subset of managed revoke audit, lifecycle rows and
privacy erasure receipts into the fixed connected restore packet. It retains
customer and audit row IDs as stable source references, translates revoker
references through the frozen OIDC derivation, and refuses conflicting audit
fields, missing bindings, machine actors, erased rows without receipts,
populated managed-only preferences and other unsupported shapes. Equal email
addresses establish no identity relationship. The host must prove its source
snapshot and completeness; the mapper does not certify issuer control. Full
managed audit rows and source-keyed acquisition history remain in the
operator-controlled source archive, outside active target-key lookup tables.
The task decision and remaining proof boundary are in the
[managed mapping record](../../docs/platform/plans/oss-m14-managed-identity-mapping.md).

The [filesystem census](filesystem/orderReviewMediaTransferInventory.ts) and
[reader](filesystem/orderReviewMediaTransferReader.ts) include both the actual
`objects/<key>` tree and reconstructible `tmp/<writer-hash>-part` files. They
retain partial uploads, cleanup files and unreferenced bytes for reconciliation;
they do not turn those states into absence or successful delivery. The reader
checks actual owner UID, private modes, single links and file continuity while
hashing bounded bytes. Its `posix-owner-mode` label describes these observed
checks, not additional filesystem ACLs, domain grants or HTTP authorization.
The source-reference reconciliation checks the same fenced source snapshot's
retained media rows against every final and partial file. It refuses missing
stored/confirmed objects, observed digest or byte-length disagreement for any
present final file including cleanup work, and unexplained files. It carries
pending and cleanup row identities with selected
writer, receipt and scheduling references; the full business-row lease/claim
state remains part of the database transfer.

[Filesystem restore](filesystem/orderReviewMediaTransferRestore.ts) prepares
and verifies the complete private tree in a sibling directory, syncs files and
directories, then renames it once into the absent runtime path. An exact
existing tree permits replay; a divergent tree refuses without overwrite. A
killed preparation can leave a private sibling artifact for the host to clean;
it does not publish partial runtime files. Source and target must stay under
the actual host's writer exclusion. Database and filesystem publication are
separate operations: the target remains inactive until both are verified.
Copying does not reset leases, complete cleanup or manufacture domain facts.
The staging entry point derives a fresh hidden generation beside the configured
serving root and refuses a name collision with that root. The later host activation must bind
the verified generation only after its other barriers pass. The route probe
compares actual
customer and operator media handlers for anonymous, owner, other customer and
operator requests on each route at source and target against independent source-domain grant
facts, binding each route media reference to the retained source row. It refuses
any grant change, observed content-type mismatch or changed
served bytes; a POSIX label alone is not access evidence.

The colocated filesystem tests exercise the actual runtime layout and refusal/
replay boundaries. The prepared [connected PostgreSQL witness](../../tests/postgres/connectedStoreTransfer.test.ts)
adds two canonical installations, actual restricted-role media access and an
independent whole-row census; its presence is not a passing installation result.
The [transfer architecture](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#existing-store-transfer-and-recovery),
[data owner](../../docs/platform/DATA_AND_MIGRATIONS.md#compatible-data-transfer)
and [M14 programme](../../docs/platform/plans/oss-m14-operations-portability.md)
retain the separate managed identity/history, effective access, all-writer
retirement and external-effect recovery obligations. These adapters neither
establish that global fence nor activate a target executor.

The [S3 conformance fixture](s3/objectStorageConformance.test.ts) labels its
owned disposable service for the [dead-owner cleanup contract](../../CONTRIBUTING.md#test-scope-and-diagnostics).
Docker start and removal calls each have a 30-second hard deadline; interrupted
cleanup never authorizes removal of an unlabeled service.

## S3 object source preparation

The local recipe reuses the [plain-Node S3 witness](s3/objectStorageConformanceScript.mjs)
with the compose-pinned Versity gateway. Its two valid gateway accounts prove
own reads and cross-account denial; anonymous and wrong-secret probes stay
separate. Bounded reads refuse excessive bytes and conflicting content versions.
The older-backup fixture retains an erased object's bytes independently of a
later host erasure obligation, then supplies the allowed retained inventory to
the existing private filesystem copier and checks absence at the destination.
That selection is host-owned fixture data, not an automatic privacy policy in
the adapter. Version/lifecycle responses are observed from the pinned gateway;
unsupported native versions and unobserved expiry cannot qualify hosted S3.
Its separate temporary versioning root permits native version/deletion probes
in a dedicated bucket; it does not admit native version-history transfer through
the fixed current-object source profile.
See the [runner boundary](../../docs/platform/RUNTIME_AND_SELF_HOSTING.md#recipe-conformance-runner).

The server-only [S3 source adapter](s3/transferObjectSource.ts) accepts an
explicitly selected SDK client; it constructs no client, credential chain or
environment binding. Imports and construction make no requests. Default selected reads
use ListObjectsV2 and GetObject. An optional `prefix` selects a finite namespace;
read keys, returned listing keys, independent object records and pending/cleanup
obligation keys outside it refuse. Keys retain their full
S3 names. A bounded census follows continuation
tokens to an observed terminal page, reads every listed object's bounded bytes,
then repeats the listing. Duplicate keys, repeated/missing cursors, unexpected
common prefixes, byte disagreement and changed listing facts refuse. The host
must still prove full-namespace read authority and hold actual writer exclusion;
two matching principal-visible listings do not establish either fact.
For the declared object profile, `captureAgainstReferences` requires a stable
source-store reference snapshot independent of ListObjectsV2 and bound to the
selected bucket. It compares every
listed key, logical version, byte digest and metadata field with those records,
and preserves explicit pending-upload, partial-object and cleanup references
with their source-record identities.
The default source-store snapshot must explicitly establish no retained native
version history; every selected profile must establish no object tags or in-progress multipart
uploads; a missing feature fact refuses qualification. Pending logical uploads
may still exist before bytes are materialized and remain retained obligations.
Pending or cleanup work can name a not-yet-materialized key; a partial object
must be listed. Missing or extra physical keys and changed references refuse.

Logical versions hash content and captured returned metadata. They are not ETag
or proof of conditional GET support. A returned native version ID is retained
as metadata and bound into the logical version. The adapter retains
returned user metadata, content type/encoding/disposition/language, cache
control, expiry representations and website redirect without supplying defaults.
An empty optional response header is absent metadata; a nonempty range response
still refuses as a partial read.
Declared missing metadata and observed nonzero tags refuse. Native version
history, ACLs, tags and provider-private metadata remain outside this export;
the selected profile cannot qualify them by omission. The fixed
`authenticated-source-read` classification means only that authenticated GET
succeeded. Bucket policy, public access, RLS and domain access require their
independent owner facts and probes before any complete-store claim.
The default qualified reference path refuses any returned native version ID,
since its current-object listing cannot establish retained version history.
An explicitly selected `nativeVersionAdmission: "single-current"` requires the
reference feature `nativeVersionHistory: "single-current"`. It enumerates
ListObjectVersions before and after capture, follows both pagination markers,
and requires exactly one latest non-null version per current key, no delete
markers and exact agreement with every captured GET version. Noncurrent versions,
changed history, missing keys and malformed or repeated cursors refuse. This
profile exports only current objects; it does not transfer version history.
The host still owns full namespace authority, writer exclusion and independent
no-tags/no-multipart facts.

The [hosted storage composition](../../tests/postgres/m14HostedStorage.mjs) uses
these same blob/source/copy boundaries within one declared test prefix. Customer
access probes call the real BFF handler with synthetic host grants; the bucket
probe separately requires anonymous denial. It creates no IAM user and claims
no cross-account authorization. Bounded reads refuse size and retained
content-type conflicts; the blob upload port itself delegates type/size policy
to its host. A later host erasure excludes the erased key before older-snapshot
private publication. Lifecycle acknowledgement stays separate from actual
noncurrent-version absence after elapsed time. Native delete hides current
reads with a marker; old versions remain role-readable until expiration or
explicit cleanup. The [runner owner](../../docs/platform/RUNTIME_AND_SELF_HOSTING.md#recipe-conformance-runner)
defines receipt states and continuity inputs.

Only a recognized NoSuchKey means absence. NoSuchBucket and ambiguous 404/NotFound
responses remain unavailable; authentication denial, cancellation, truncated
bytes and version/integrity conflicts retain separate existing error codes.
The prepared [protocol tests](s3/transferObjectSource.test.ts) include actual SDK
deserialization/signing with explicit synthetic credentials and an injected HTTP
handler in a plain Node child so the optional SDK uses its actual Node export
conditions. This exact test carrier is registered in the existing
[public execution inventory](../../scripts/oss-publication-contract.ts);
registration adds no command, job or provider capability. That source is not a passing local-storage or managed-provider
qualification; no live source or credential operation is implied.

## Owns

Risk's native and managed adapters now re-export the existing structural factories
from `@openlup/platform/risk/server`. SQL calls, evidence reads, fingerprints,
error identities and readback stay unchanged. Managed admin decisions still
re-read detail and return `replayed: false`; native decisions preserve the SQL
replay field. Hosts still construct clients and executors, authorize operators
and map their trusted identities to the selected rail. No adapter activates risk.


The reference [migration binding](postgres/migrationRunner.ts) delegates ledger
validation and row reads to `@openlup/platform/migrations`. Its mock witness
models the ledger read separately from each migration transaction. Legacy
bootstrap ownership remains accepted; qualified selection retains its stricter
session-owner and role-graph admission. In the runner, qualified inventory
shares the validated ledger observation. The
[migration owner](../../packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue)
defines the shared behavior.

The [native fulfillment observation lifecycle](postgres/fulfillmentObservationLifecycle.ts)
binds the existing G17 lookup/ACK pair to native dispatch SQL. It consumes an
already-verified observation with exact shipment correlation and selected
provider, rechecks current state and preserves retained acceptance on replay.
Caller-owned verification and transaction/login authority remain prerequisites;
this adapter opens no connection, issues no provider request and adds no SQL or
grant. Its [architecture owner](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#existing-store-transfer-and-recovery)
and [restricted-login proof](../../packages/core/docs/guide/upgrade/database-migrations.md#check-application-compatibility)
define the scope.

Commerce returns and native review lifecycle/media adapters delegate to
`@openlup/platform/commerce/server`; the former paths retain factory identity. Returns
forward the principal, owner-bound replay key and unchanged request arguments;
request/approve/reject record intent without receive/restock/refund execution.
Review adapters retain native receipt validation and transactional promotion.
Hosted feedback submit/token-check facades use a separate managed RPC lifecycle:
adopters must supply those RPCs, which native `db/platform` does not provide.
The private filesystem review-media store stays here; M02 blob storage lacks its
private read, inspection, temporary write and promotion operations. Package tests
own the moved adapter assertions; colocated facade tests pin export identity.
The unused root payment webhook normalizer and its 26-case witness have
retired after production-importer checks. The opt-in package implementation and
witness remain. Root payment execution, reconciliation and failure algorithms
also retire in O-P3b-2: existing host factories now use the eleven experimental
vendor-subpath helpers. The factories retain flags, repair capability projection,
payer fallback and localized return translation; SDK construction and simulator
behavior remain host-owned. Existing root diagnostic/producer cases now consume
package factories, mappings and explicit persisted evidence fixtures. The [payment retirement ledger](../../docs/platform/plans/oss-a2-payment-adapters.md#o-p3b-1-unused-root-retirement-2026-10-22)
records the separate root and adopter legs.

The native SKU envelope reader, its mapper and the isolated draft store now
have their package implementation under `packages/platform/src/catalog/`.
The old store paths preserve factory identity through named package exports;
no pool, SQL body, authority error or draft refusal changes. The old native
mapper path was removed because nothing imported it; its implementation now
lives only in the package. The managed envelope keeps its own mapper. No public
helper export or package deep import is introduced. Rich catalog interpretation
and native price-authority
composition stay reference-owned. Sparse catalog units 1/8/58/59/61 are package
projections of existing canonical SQL, not another migration history.


The native bundle read store and query statements are implemented by
`@openlup/platform/catalog`. The former PostgreSQL paths retain named exports;
runtime callers still supply the executor, with no pool or role-switch change.
The native write store and shared routine marshalling now delegate through
re-export facades to that same catalog entry. Its pooled transaction lane and
SQLSTATE errors retain their existing behavior and constructor identity; managed
transport binding, authorization and response mapping remain here. Catalog's SQL descriptor projects canonical units 16/19 unchanged; it is not
an installation chain. Real PostgreSQL tests characterize incumbent reads,
write-routine rollback/replay and grants, without mounted or actor-kind parity.

- Provider-specific execution decisions for a named local port.
- Simulator/noop implementations used by hidden preview and local tests.
- Mapping from provider responses back to domain-neutral result objects.

The reference promotion admin adapter supplies the legacy first-subscription
percentage from the existing quote-discount composition to both semantic row
mapping and the pre-update technical-row check. Neither classifier chooses a
default. Reusing the same named reference value preserves the adapter's
system-managed read-only refusal, mirror ownership checks and currency mapping;
no database predicate, query or audit behavior changes.

The reference payment-control store takes verified ingress identity from the
normalized `openlupEvidence.fingerprint` on the first insert. Receipt time and
adapter audit payload do not redefine that identity. On replay it reads the
winning row's `source_evidence.observedAt`; missing durable clock evidence
refuses processing. The selected package ingress applies and post-processes at
that first receipt instant (D11). Existing routes are not automatically moved
to the opt-in ingress. Direct missing-audit tests cover failure diagnosis, alias
activation, saved-method consent and profile alias presentation; the profile's
existing presentation fallback grants no recurring execution authority.

The OMS managed binding delegates RPC translation and neutral query hydration
to `@openlup/platform/commerce/server`. It supplies the existing structural query
capability, column names, identity and provider projections; client construction
and provider evidence remain reference-owned. The mutation client itself is
RPC-only, so order operations need no table capability. Existing control-plane
projection and exact replay/refusal results keep their prior behavior.

Commerce order-draft, runtime-finalize, intent-persistence, resume, cancellation
and reservation-sweep implementations now come from
`@openlup/platform/commerce/server`. These reference paths bind structural clients
to the incumbent frozen schemas, ordered finalize arguments, command response
projection and phone normalizer. Verified subject stamping remains last in the
package store. Table filters, RPC names, argument order, retry bounds and nominal
error identity are preserved. Catalog-admission refusals now remain conflicts
without superseding; stale acquisition terms reach the existing safe compensation
and reprice path. Reservation allocation, provider execution and runtime composition
retain their owners; no second executor is installed.

The physical commerce availability calculation is now supplied once by
`commerce/server`; this adapter retains only the SDK boundary and the provider
predicate. Table read order, local/provider branches and terminal-hold exclusions
are unchanged. Managed reservation allocation remains here, using M06's exported
reservation policy. Its response binding scopes inventory lock failures to
retryable details; lock contention never enters schema fallback or changes the
retry key. Cancellation still delegates to the injected K2b adapter.

## Does Not Own

- Provider HTTP clients, env parsing, signatures, and low-level payload
  verifiers: `server/infra/*`.
- Domain state machines or persistence decisions: `server/domains/*`.
- Route auth/rate-limit/session composition: `server/bff/*` and `api/cron/*`.

## Rules

- Adapters must be injectable and testable without live provider credentials.
- Provider errors must be sanitized before leaving the adapter boundary.
- Live mutations require an adopter-owned explicit gate and release evidence.
  This source directory does not select a provider or activate a capability;
  [Architecture and extension boundaries](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md)
  owns the public seam.
- The transactional send port and the admin role notification adapter
  read the selected `#email-presentation` import from the root `package.json`.
  The public map selects the neutral example; an adopter can select its own
  presentation in its application manifest without changing these adapters.

The managed client-auth link binding supplies the identity package with the
settings-reading email-trust policy, independently of bundle selection. Before
creating or linking by email, soft provisioning requires automatic confirmation
off and declared email-verifying providers. Unsafe or unavailable settings return
a stable soft-account refusal without a new identity or contact link. Matching
existing links remain replayable. See the [identity migration](../../docs/platform/IDENTITY.md#responsibility-and-composition)
for explicit adopter policy injection and the trust boundary.

M04 B2 delegates invoice and role content/rendering to the
[reference binding](../../src/domains/communications/email/referenceContentBinding.ts).
Invoice accepts optional construction locale (Polish default); EN uses the localized
account route. Default invoice and all role bytes stay identical, including pending
invitation wording. Send guards, processing evidence before invoice send, PDF/key,
uncertainty mapping, notification controls and ledger ordering remain adapter-owned
and unchanged. The private-label inquiry presenter is untouched; generic inquiry
has only a pure presentation binding and no activated sender.

## Capability Map

| Capability | Current adapters | Owns | First docs |
| --- | --- | --- | --- |
| Payment execution and reconciliation | `stripe/`, `tpay/`, `noop_payment/` | Provider execution, webhook normalization, sandbox/noop behavior, and payment-provider evidence mapped back to payment-control contracts. | `../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md`, `../../src/domains/payment/README.md` |
| Fulfillment execution | `dhl/`, `omnipack/`, `noop_shipping/` | Carrier/3PL execution, simulator behavior, and fulfillment-provider evidence mapped back to fulfillment contracts. | `../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md`, `../../src/domains/fulfillment/README.md` |
| Accounting document execution | `fakturownia/`, `accounting/` | Provider invoice/PDF/email/KSeF execution or preview test-provider behavior after accounting policy approval. | `../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md`, `../../docs/platform/DATA_AND_MIGRATIONS.md` |
| Company identity lookup | `mfVat/`, `gusCeidg/`, `ceidg/` | Country/provider-specific lookup enrichment behind the company-identity contract. | `../../docs/platform/RUNTIME_AND_SELF_HOSTING.md`, `../../src/domains/company-identity/README.md` |
| Reference market composition | `market-packs/` | Explicit reference company rules/provider selection, address schema objects and independent language/settlement facts supplied by the host; no mounted routes or provider activation. | [Reference composition](#opt-in-reference-market-composition) |
| Reference market delegation | `market-packs/`, `../domains/company-identity/` | Existing reference rules, provider selection and schema bundle feed the package lookup and handler through the domain and BFF facades; the package owns one shared cache. | [Reference composition](#opt-in-reference-market-composition) |
| Communications delivery and sync | `resend/`, `noop_newsletter/` | Email/newsletter provider execution, ledgers, delivery timeline, and provider-neutral sync evidence. | `../../docs/platform/CANONICAL_CONTRACTS.md`, `../../src/domains/communications/README.md` |
| Storage/blob | `@openlup/platform/blob`, bound by `server/adapters/supabase/blobStorage.ts` and `server/adapters/vercel/blobStorage.ts` | Blob storage port implementations for hosted and self-host profiles; the reference bindings pass the environment and keep their former import paths. | `../../docs/platform/RUNTIME_AND_SELF_HOSTING.md`, `../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md` |
| Data gateway and migrations | `@openlup/platform/data` and `/migrations`, bound by `supabase/` and `postgres/` | DataGatewayPort and migration-runner implementations for managed backend and direct-Postgres bundles. The bindings supply the Supabase client factory, the process environment, this application's migration catalogue and lock name, and the named role-free lanes. | `../../docs/platform/DATA_AND_MIGRATIONS.md`, `../../docs/platform/RUNTIME_AND_SELF_HOSTING.md` |
| Catalog reads | `supabase/`, `postgres/` | Row-assembled catalog read ports. Both select `primary_sku_id` and the two SKU sellability columns in every projection and leave variant order and primary SKU resolution to the catalog assembler, so no read depends on the order rows arrive in. | `../../src/domains/catalog/README.md` |
| Scheduler/runtime | `@openlup/platform/http`, `/scheduler` and `/job-ledger`, bound by `server/adapters/node/httpRequestAdapter.ts`, `server/adapters/scheduler/jobRegistry.ts`, `server/adapters/postgres/platformJobRunLedger.ts` and `server/adapters/supabase/platformJobRunLedger.ts` | Scheduled job registration/execution and platform runtime seams. The job registry binding names `config/platform-runtime.json` as its default source. | `../../docs/platform/RUNTIME_AND_SELF_HOSTING.md`, `../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md` |
| Auth and identity | `supabase/`, `postgres/operatorInvitations.ts`, `email/adminRoleNotificationPort.ts` | Admin/customer verification and account linking. Direct operator invitations retain the package transaction lane and pending lifecycle. Managed invitations insert active membership immediately, recover duplicate inserts, retain identities on failure and refuse revoked-member reinvitation. Managed verification and removal use actor clients without lifecycle metadata or compensation. Managed mail describes active membership without pending/deadline copy and uses `admin-membership:<principalId>:<role>` for delivery and timeline identity; direct mail retains the invitation-attempt key and deadline. Reference invite/remove runners pass their message catalogue to the package, and the invite runner selects the role-mail locale through the existing input. Notification delivery remains application-owned. | `../../docs/platform/RUNTIME_AND_SELF_HOSTING.md`, `../../docs/platform/CANONICAL_CONTRACTS.md` |
| Simulators/noops | `noop_payment/`, `noop_shipping/`, `noop_newsletter/`, `accounting/` test provider | Deterministic local/preview behavior that proves domain contracts without live provider side effects. | Owning domain README and [Architecture and extension boundaries](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md); adopter configuration is separate deployment evidence. |

### Payment execution and reconciliation

Payment adapters translate control actions and external observations to the
neutral payment boundary; simulator adapters support local contract execution.
Provider selection, retry policy and settlement admission stay with the payment
owner and host composition.

### Fulfillment execution

Fulfillment adapters translate carrier or 3PL operations and tracking
observations to neutral delivery contracts. They do not decide whether a
shipment is authorized or whether customer-facing delivery evidence is complete;
those remain with the fulfillment and host owners.

### Accounting document execution

Accounting adapters implement document-provider operations or bounded
test-provider behavior after accounting policy selects a capability. Credentials,
seller eligibility and correction admission remain separately owned; an adapter
does not establish an active accounting deployment.

### Company identity lookup

Company identity lookup adapters return registry enrichment through the
company-identity boundary. A lookup result is provider evidence, not proof of
seller authority, account ownership or local policy approval.

### Communications delivery and sync

Communications adapters bind delivery and sync ports, including provider-
neutral receipts where selected. Hosts retain copy, consent, sender and egress
policy; a captured or no-op result is not an external delivery.

### Storage and blob

Object-storage adapters implement the selected storage ports. They do not infer
namespace completeness, writer exclusion or customer access. The filesystem
transfer inventory/reader/restore family uses the stricter connected-store
owner above; the object-source capture profile has its own section.

### Managed data and domain bindings

Database-backed adapters bind customer, commerce, subscription, inventory,
communications and support ports to a selected host client. They translate
persisted rows and command results; they do not select a deployment's
authorization policy or independently qualify its schema and effective grants.
PostgreSQL domain bindings are documented separately because their connection
and transaction surfaces differ.

### Scheduler and host runtime

HTTP request adaptation, scheduler bindings and runtime adapters connect
declared handlers and jobs to host execution surfaces. The host supplies
route/job admission, security policy, deadlines, environment and lifecycle; a
listed handler or schedule is not thereby an active endpoint.

### Authentication and identity

The JWT verifier adapts provider-neutral identity claims at the auth boundary.
Signature validation and claim parsing do not by themselves authorize an actor;
the identity owner and host policy define subject verification and permissions.

### Simulators and captured adapters

Captured results and no-op behavior make narrow contracts executable in local
or preview paths without a live provider effect. Their evidence remains bounded
to the selected fixture and adapter behavior, not a hosted capability claim.

## Public navigation and availability

The direct [migration binding](postgres/migrationRunner.ts) delegates to the
package executor and keeps legacy as its default. Explicit qualified selection
adds the reference catalogue, restricted runtime/optional restore principal
bindings, startup transport and [read-only session admission](postgres/qualifiedInstall.ts).
Its explicit qualified source selection currently contains 95 units; the
legacy selection remains the default at 91 units. Neither source plan is
installed or hosted qualification. The
[migration owner](../../packages/core/docs/guide/upgrade/database-migrations.md#select-the-complete-catalogue)
records its binding shapes and outstanding production proof.

Use [Architecture and extension boundaries](../../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md)
for public ownership and extension seams, and the
[publication catalog](../../config/openlup-publication-catalog.json) for the
bounded public-source inventory. A repository path establishes source existence
at the reviewed commit; a listed `/api/...` value is a logical interface
coordinate. Mounting needs separate dispatcher or registry evidence, and even a
mounted reference interface is not proof that an adopter deployment exposes it.

The managed observability event reader projects only `subscription_id` and
`event_type`, filtered on `occurred_at` within the preceding 24 hours and capped
at 2,000 rows. It needs SELECT on those three columns, not event payload access
or direct INSERT. The unbound winback adapter does not establish a runtime
writer requirement. Tests retain the window's old-versus-recent reminder signal.


Identity verification, account linking, admin directory gateways, profile reads and direct session/challenge adapters now delegate to the [identity module](../../docs/platform/IDENTITY.md). The reference bindings retain SDK loading, mail delivery, sender and origin policy. The package accepts structural clients and an explicit JWT loader; the application remains responsible for selecting them.

## Communications package delegation

The communications receipt, capture, newsletter webhook, preference-token and sync
adapters delegate to `@openlup/platform/communications`. Structural clients and
RPC names are unchanged. The managed receipt binding keeps environment parsing,
service-scope construction and fixture cleanup here; only its RPC/store algorithm
moves. The direct receipt binding supplies its existing role-free transaction
lane. Host senders, ACL composition, invitation copy/dedupe/expiry and the shared
communications control-plane adapter stay at their current owners. No provider
SDK or platform-to-outbox package dependency is added. The mail-provider
reference adapters, timeline and send-ledger helpers retain their original
implementation and imports. The package also supplies explicitly selected
[protocol adapter subpaths](../../docs/platform/CANONICAL_CONTRACTS.md#opt-in-node-protocol-adapter);
those imports do not replace or activate the reference bindings.

B1 routes every supported injected mail sender through package admission before
its effect. The four reference mail-port changes are guard insertions only;
default selection and the concrete client stay unchanged. The invoice witness
admits its synthetic fixture explicitly and adds raw-injection refusal, preserving
all prior timeline, key, PDF and uncertainty assertions. Neutral intake and admin
ports enforce the same boundary. The Auth API uses the package envelope bridge
to retain maintained transport admission; signature/render/control/send/evidence
order is unchanged. See the [transport contract](../infra/email/README.md#contract)
for alternate-sender composition and the trust boundary.


Native communications adapters export the four factories through
`@openlup/platform/communications`.
Each capability uses the existing role-free transaction lane under explicit host
owner authority and refuses unsafe effective browser/PUBLIC/column/inherited ACLs.
Directory requests additionally need a verified active human communications
operator checked in the transaction. Protocol reads and membership effects remain
host-injected; no managed/vendor path is replaced. The
[callable native composition](../runtime/communications/communicationsLifecycleBinding.ts)
adds no process or route activation. [Real-PG proof](../../tests/postgres/communicationsNative.test.ts)
covers durable effects, concurrency, token/ACL refusals and rollback; the
[package guide](../../docs/platform/PLATFORM_PACKAGE_REFERENCE.md#native-communications-operations)
defines the bounded consent guarantee and schema prerequisite.

The C-compose [native preference adapter](postgres/communicationPreferences.ts)
uses the packaged native sync store's bounded `registerPreference` operation.
It commits only denied/suppressed state and default-purpose membership work;
there is no provider call or independent executor. A failed work insert rolls
back permission persistence. Signed-token routes select this adapter explicitly;
missing database/binding/provider identity refuses without managed fallback.
Native legacy tester lookup is unavailable, while the managed adapter retains it.

The native promotion read/sweep implementation now belongs to
`@openlup/platform/promotions`; `postgres/promotionClaims.ts` retains its two
named compatibility exports. The host still injects the same query executor.
The package does not add a reservation or claim writer; managed promotion
adapters remain here with their existing read-only/mirror fences. Native query
characterization moves with the store, while real PostgreSQL evidence lives in
`tests/postgres/promotionsNative.test.ts` and uses the complete canonical chain.

## Managed correction recovery

The accounting invoice adapter calls the versioned correction claim and passes
its claimed attempt to both finalizers; a returned refusal is a persistence
error, including a stale or inactive lease. Legacy attempted rows without a
persisted create identity remain visibly unresolved for provider reconciliation.
The test provider's explicit recovery bridge derives correction IDs and numbers
from correctionRef; repeated recovery returns the same receipt and independent
corrections of one order remain distinct. The unchanged legacy vendor method is
not a supported recovery binding. Vendor wire/parent/absence proof belongs to the
separately owned conforming bridge. No live provider is used by these tests.

Managed correction RPC arguments bind by parameter name; the adapter retains the donor object key order.

See the [M09 forward owner](../../docs/platform/DATA_AND_MIGRATIONS.md#m09-invoicing-forward-design-and-control-approval) for the registered managed-correction limit, follow-up and finalization semantics.

The native paid-order document facade delegates its unchanged local constructor
SQL to `createPostgresInvoiceStore`, retaining explicit provider metadata,
request key bytes and document reference/status/replay. The zero-tax positions
belong only to this local path. Fiscal invoicing requires frozen host facts;
missing facts never authorize a guessed invoice or consume an owed duty.

The invoice read adapters retain legacy database columns and HTTP/SDK queries.
Their compatibility shim calls the package lineage resolver. The optional native
customer-history projection checks owner/order before its host query and returns
only safe P1 history fields, preserving correction parents, signed totals and
currency. An unavailable native projection returns typed `host_binding_required`;
no raw metadata, signed URL, storage receipt or fiscal parity is inferred.

The operator invoice summary maps persisted failures to the closed invoice
allowlist and omits free-text provider messages, including URLs and credentials.
Unknown historical codes become `unknown`; attempts, retryability and recovery
guidance remain visible.


Managed subscription failure adapters preserve applied-transition attribution.
The cycle adapter extracts the apply result's attempt and sends it unchanged;
the runtime request carries a required nullable field and selects the attributed
RPC arity explicitly. Webhooks read failed/expired business transitions by stored
event and intent, refusing unavailable or conflicting attribution before the
opener. Simulator settlement retains the canonical transition time and attempt.
Current/prepared attempt hints cannot supply this authority. The
[managed replay contract](../../docs/platform/DATA_AND_MIGRATIONS.md#m10-9-attempt-replay-control-fixtures)
owns fresh NULL refusal and the existing-donor host mapping.

The platform control-plane compatibility adapter forwards to
`@openlup/platform/operations/server`. It still accepts the existing structural
SQL executor and operator ID, uses the same fixed routines and preserves
command hashing, row decoding and conflict/error mapping. Native pool/transaction
ownership and managed RPC translation stay with the reference bindings; the
package creates neither a connection nor a provider client on import.


The connected transfer profile restores order refund requests after their
provider evidence, preserving reserved balances, paid positions and replay keys.
A managed subscription with no recorded bundle has a null bundle template.

The connected transfer profile retains subscription dunning cases and queued
notifications alongside retry obligations. Case and notification customer links,
recovery paths, payloads, leases and delivery results keep their original meaning
on restore. References and payloads can identify a customer; use opaque references
and apply the profile's transfer limits and existing erasure limitations. Transfer
must not reset a delivery lease, retry rung or token expiry/revocation.
