---
kind: feature
audience: npm
---
`./lifecycle up --brief brief.json` starts a store from one JSON file: its own
brand, products, prices, delivery intervals and mode, on its own database with
only its own products. A wrong brief is refused before anything is written, and
the same brief again changes nothing.

Migration: No change is required. The option needs `owned/brief.ts`,
`owned/brief-store.ts` and the matching `owned/store.config.ts` of a new
extraction. A managed upgrade keeps your owned files and does not add them, so
the option is refused there with `starter_brief_owned_files_missing`. If you
merge the new `owned/copy.ts`, `owned/market.config.ts` or
`owned/store.config.ts` into your store, also add the first two files, because
the new versions import them, and `public/media/product.svg`, the picture of a
product or brand without an image.

A new store in the United States checks real ZIP codes and telephone numbers.
An upgraded store keeps the rules in its own `owned/acquisition-policy.ts`. To
adopt the new rules, copy `savedAddressValidation` from a new extraction.
