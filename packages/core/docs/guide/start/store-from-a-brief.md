# Start a store from a brief

This command needs a starter from 1.18.0 or later; check `.starter-origin.json`.

One JSON file can describe a new store: its brand, products, prices, delivery
intervals and mode. One command checks the file and starts the store on its own
database, with only the products in the file. Guests can buy there once or by
subscription, without signing in.

## Write the brief

Create the store first with `npx @openlup/platform create northleaf`. It also
installs the packages. Then use the start command with `--brief`. The plain
`./lifecycle up` starts the example store, and its database refuses a brief.
[Prepare the application](../how-to/build/customize-the-starter.md#prepare-the-application)
lists what it needs. Then write `brief.json` in the new directory:

```json
{
  "format": "openlup.brief/v1",
  "store": { "id": "northleaf", "mode": "test_store" },
  "brand": {
    "name": "Northleaf",
    "strapline": "Daily supplements, delivered",
    "description": "Simple daily supplements from a small team.",
    "supportEmail": "help@northleaf.example",
    "colors": { "ink": "#14231b", "paper": "#fbfaf6", "accent": "#1f6b45", "accentInk": "#ffffff", "border": "#d9ddd3" },
    "hero": { "alt": "A plain supplement bottle", "title": "Feel steady, every day", "body": "Pick a routine. Change or stop it at any time." }
  },
  "market": { "country": "US", "currency": "USD", "locale": "en", "timezone": "America/New_York" },
  "products": [
    { "slug": "magnesium", "sku": "MAG-60", "name": "Magnesium", "description": "Magnesium capsules.", "details": "60 capsules.",
      "contents": "60 capsules", "price": "29.00", "subscribable": true, "stock": 120, "netWeightG": 90 },
    { "slug": "shaker", "sku": "SHAKER-1", "name": "Shaker bottle", "description": "A plain shaker.", "details": "Holds 600 ml.",
      "contents": "1 bottle", "price": "12.00", "subscribable": false, "stock": 40, "netWeightG": 180 }
  ],
  "plans": { "cadencesDays": [30, 60], "defaultCadenceDays": 30, "discountPercent": "10" },
  "shipping": { "flat": "5.00", "freeFrom": "50.00" },
  "tax": { "mode": "not_calculated_test_only" },
  "providers": { "payments": "simulator", "email": "capture", "tax": "none", "shipping": "manual" },
  "target": { "kind": "local" }
}
```

## Describe the products and images

Leave out `plans` when no product has `subscribable: true`. Set `offer.leadingMode` to `"one_time"` or `"subscription"` to choose the default purchase mode, and set `oneTime: false` on a product to make it subscription-only. Optional `returns` configures `days` (return window) and `reasons` (`code` and `label` entries), and optional `operator.email` records the intended initial operator (it never grants access on its own). For local US tax-exclusive testing, set `tax.mode` to `"us_exclusive_test_table"` together with `providers.tax: "local-test-table"`. Add images as `brand.hero.image` and `products[].image`, with paths inside the folder of the brief. A product can also have `gtin`, `imageAlt` and `warning`. The
[brief reference](https://github.com/openlup/openlup/blob/openlup-core-v1.25.0/docs/platform/PLATFORM_PACKAGE_REFERENCE.md#store-brief)
describes every field and limit. To inspect the schema or validate a brief offline, run in the directory of the store:

```sh
npx --no -- openlup brief schema
npx --no -- openlup brief check brief.json --json
```

Leave out `shipping.freeFrom` when delivery is never free. Delivery intervals are in
days, so every two weeks is 14.

## Start the store

```sh
./lifecycle up --brief brief.json
# Or bootstrap the initial operator in the same step:
./lifecycle up --brief brief.json --operator owner@northleaf.example
```

`create` gave the store its own Docker Compose project name in `.env`, so several
stores on one computer keep separate containers and data. Keep that file. If the
shell exports `COMPOSE_PROJECT_NAME`, unset it first: that name wins over the file,
and the first start would use that project or be refused. Stores that run at the
same time also need different ports. Set the port for each start, for example
`OPENLUP_STARTER_PORT=4320 ./lifecycle up --brief brief.json`.

The `ready:` line gives the address of the store. The next line names the command
for the operator panel. Add `--json` for a report on stdout.

## Correct or change the brief

- **A wrong brief** is refused before anything is written. Each finding gives the
  place in the file, what is wrong, how to correct it and the command to repeat.
- **The same brief again** changes nothing.
- **A changed brief** can change texts, images, colors, delivery prices, warnings
  and the target. The database keeps the store ID, mode, market, plans, and the
  products with their prices and stock. A change there is refused with
  `starter_brief_change_refused`, which names the fields. Start a new store for it.
- **A database of another store** is refused with `starter_brief_store_exists` or
  `store_mode_mismatch`, also when both stores have the same ID. The database
  carries a digest of the fields that it keeps, and each start compares it.
- **An image that changes while the command runs** is refused with
  `starter_brief_image_changed`. The store gets exactly the checked images.
- **Providers** in the brief are names; `./lifecycle up --brief` connects none of
  them. A named payment or tax provider without a mounted adapter refuses checkout
  or tax calculation with `starter_payment_provider_unbound` or
  `starter_tax_provider_unbound` (HTTP `503`) rather than silently substituting
  the local payment simulator or local test tax table. Run
  `./lifecycle readiness --json` to inspect effective bindings and next actions.
  With the local payment simulator, finish a test order in the shop by selecting
  "Complete payment", "Pay" and "Simulate successful payment".

## Keep the generated files

The command writes its copy of the brief to `owned/` and the images to
`public/media/`. The first start also points the browser proof at the new store.
Commit these changes. Change the brief and repeat the command instead of editing
the copy. Another file in `owned/` turns the copy into the configuration. Edit it
for a setting that the brief does not have. The `AGENTS.md` of the full starter
names both files. Before you use the store with customers,
replace the test texts and terms in `owned/copy.ts`.
