---
kind: fix
audience: npm
---
`./lifecycle up` now accepts a starter store that lists a product in
`offer.products` after publishing it. The installer leaves the published product
as it is, with its price and any recorded stock. Before, it stopped with
`starter_installation_failed`, because the SKU already existed.

Migration: No database step is required. `./lifecycle upgrade --to <version>`
delivers the changed file.
