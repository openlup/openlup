---
kind: fix
audience: npm
---
The starter host refuses to start with a database when a fulfillment, email or invoicing
provider is mounted on a seam that the host never calls. The refusals
`starter_fulfillment_provider_unused`, `starter_email_provider_unused` and
`starter_invoice_provider_unused` name the files to change.

Behavior change: 1.16.0 accepted such a provider and started, but the host
never called it, so no shipment, email or invoice reached it through that seam.
A store that also calls the adapter from its own code, or reads it from
`ownedSeams`, worked before and now stops too.

Migration: If a store mounts `fulfillmentAdapters`, `emailTransport` or
`invoiceProvider` under `providerBindings` in `owned/host-mount.ts`, or returns
`mode: 'provider'` from the matching factory in `owned/`, remove it before the
upgrade. The factory must return its default when the host calls it without
options. To keep using the adapter, import it directly in your own store
operation or store job. Stores with the default seams need no change.
