---
kind: fix
audience: npm
---
The starter host refuses to start with a database when a fulfillment, email or invoicing
provider is mounted on a seam that the host never calls. Before, the store
started normally and the provider received nothing. The refusals
`starter_fulfillment_provider_unused`, `starter_email_provider_unused` and
`starter_invoice_provider_unused` name the files to change.

Migration: If a store mounts `fulfillmentAdapters`, `emailTransport` or
`invoiceProvider`, or returns `mode: 'provider'` from the matching factory in
`owned/`, remove it before the upgrade. Call the adapter from your own store
operation or store job instead. Stores with the default seams need no change.
