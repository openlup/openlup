# Glossary

Use these definitions when reading the guide.

- **Adapter:** An implementation that binds a port to infrastructure and translates its external data into the port's contract.
- **Application-owned:** Supplied and maintained by your application, including its composition, policies, host bindings and integrations.
- **Binding:** A browser-side input that a store's client supplies to a storefront function, such as storage, a transport call or an identifier generator. It is not a server port: a port is implemented on the server and consumed by an engine.
- **Cycle:** A scheduled subscription occurrence with its own template and pricing snapshots, payment status and retry state.
- **Stable API:** A public contract covered by the [stability policy](reference/stability.md#public-api) and the subpath’s declared classification.
- **Dunning:** The payment-retry ladder for a failed subscription cycle; exhaustion ends automatic retries without pausing the subscription.
- **Edit window:** The time when an active subscription can be edited, before the cutoff calculated from its next cycle and template's edit-window hours.
- **Maturity:** The classification assigned to an exported package subpath in its release contract.
- **Migration (SQL catalogue):** A SQL unit in an ordered schema history, identified by a manifest that binds its path and bytes.
- **Outbox:** Stored events awaiting dispatch to application handlers; the outbox rail provides transactional enqueue and at-least-once dispatch.
- **Port:** A contract through which application composition supplies an implementation required by an engine or service.
- **Provider:** An external service reached through an application's selected integration.
- **Readiness:** Evaluation of supplied package inventory, contributions, bindings and schema observations for a particular candidate, yielding `ready`, `unsatisfied` or `unknown`.
- **Readiness code:** A machine-readable identifier on a readiness issue, paired with its subject and a suggested fix.
- **Refusal:** A result that declines an operation because its requirements are not met; subscription-engine refusals are returned as values.
- **Refusal code:** A machine-readable reason for a refusal, such as `edit_window_closed` in the subscription engine.
- **Subpath:** A declared package import entry after its package name, such as `@openlup/core/subscription`.
- **Subscription:** The recurring relationship holding a customer's template, lifecycle status, next cycle time and payment-method reference.
- **Anchor:** An attribute on a store page's element that names the state the page shows or an action a buyer can take, which the storefront runner reads; see the [storefront verdict](reference/storefront-verdict.md#fields).
- **Scenario:** A storefront proof scenario: a buyer journey with a stimulus, the ledger safety it must keep, the progress it must reach and a control; see [storefront scenarios](reference/storefront-scenarios.md).
- **Subject:** The buyer one storefront run creates, whose ledger the observer counts; see the [storefront verdict](reference/storefront-verdict.md#fields).
- **Tier:** The kind of store a storefront run claims to have driven, such as a preview over fixture data; see [tiers](reference/storefront-verdict.md#tiers).
- **Verdict:** The record of what one storefront scenario run observed and concluded, with its result and findings; see the [storefront verdict](reference/storefront-verdict.md).
- **Upgrade set:** The `@openlup/*` packages used by an application, upgraded together to the same exact version.
