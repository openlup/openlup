`./lifecycle scaffold client` copies unstyled React checkout, payment-status and recovery views into the store, with their fixture-proof declaration and localized route prefixes.

Migration: Upgrade the managed starter files, then run `./lifecycle scaffold client` if the store has no `owned/client/`. Merge the printed declaration into any existing proof file, install the unit dependencies, and run the starter's `proof:fixture` script from the application root.

The missing checkout submit anchor control exits 1 and saves a `failed` verdict with the default adapter's `adapter_anchor_missing` finding. The run earns no proof or readiness credit.
