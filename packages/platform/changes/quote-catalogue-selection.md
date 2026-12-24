---
kind: feature
audience: npm
---

`createPostgresCommerceQuoteCatalogReadPort` takes an optional `skuCodes`: 1 to 100 unique codes. The port then reads and verifies only these active SKUs instead of the whole catalogue, and a fault in another product does not refuse the read. Without the option nothing changes.
