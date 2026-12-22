---
kind: fix
audience: npm
---
The starter's managed tests use a fixed demo store instead of the first
configuration in `owned/`. A store can change its brand, market, prices and
products, including to United States prices without tax, and keep a green test
suite. Tests about the store itself still follow `owned/`. When you rename a
configuration, update its id and selection links in
`owned/storefront-proof.json`.
