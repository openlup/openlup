---
kind: fix
audience: npm
---
The starter host refuses to start when a fulfillment, email or invoicing
provider is mounted on a seam that the host never calls. Before, the store
started normally and the provider received nothing. The refusal
`starter_provider_seam_unused` names the seam and the files to change.

Migration: If a store mounts `fulfillmentAdapters`, `emailTransport` or
`invoiceProvider`, or returns `mode: 'provider'` from the matching factory in
`owned/`, remove it before the upgrade. Call the adapter from your own store
operation or store job instead. Stores with the default seams need no change.
