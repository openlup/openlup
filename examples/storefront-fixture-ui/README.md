# React checkout on the OpenLup fixture host

This example uses React and the OpenLup checkout controller to take a cart
through buyer details, order review and scripted payment. The starter host
supplies the quote and payment status. You can reload a pending payment or
open a recovery link to see how the client restores the checkout.

## Set up the starter host

Use macOS or Linux with Node >=24.22.1 <25 (pinned 24.24.0), npm 11.21.3, Git and tar. You need access to
the npm registry and Playwright's Chromium download. The fixture uses no
database or payment account.

From the repository root, extract the starter into `../storefront-fixture-host`,
an empty directory next to the repository. To use a different directory, set
`OPENLUP_FIXTURE_STARTER` to its absolute path before running these commands.
The [starter extraction instructions](../neutral-store/README.md#contributor-candidate-workflow)
explain how the local archive import prepares the starter's lockfile. Here the
archives come from the public 1.5.1 npm packages.

```sh
starter="${OPENLUP_FIXTURE_STARTER:-$PWD/../storefront-fixture-host}"
archives="$(mktemp -d)"
node examples/neutral-store/extract.mjs "$starter"
npm pack --pack-destination "$archives" \
  @openlup/core@1.5.1 @openlup/outbox@1.5.1 @openlup/platform@1.5.1
(
  cd "$starter" &&
  ./lifecycle candidate "$archives/openlup-core-1.5.1.tgz" \
    "$archives/openlup-outbox-1.5.1.tgz" "$archives/openlup-platform-1.5.1.tgz" &&
  npm ci
)
```

## Build and preview the storefront

From the repository root, save the build path and enter the example directory.
Copy the package template to install its exact registry versions.

```sh
static_root="$PWD/examples/storefront-fixture-ui/dist"
cd examples/storefront-fixture-ui
cp package.template.json package.json
npm install
npm run build
```

To browse by hand, start the host using the `starter` and `static_root` values
above. Open `/api/fixtures/state/cart.with_selection` on the printed loopback
origin to start at a prepared cart, or `/api/fixtures/state/checkout.declined`
to open a staged recovery link.

```sh
(
  cd "$starter" &&
  node --experimental-strip-types host/server.ts --data-mode fixture \
    --configuration supplements --port 0 --static-root "$static_root"
)
```

## Run the local proof

From the example directory, run the adapter unit test and the browser proof.
Playwright starts its own fixture host and checks payment status after reload,
the fixture ledger, and recovery links at a 320-pixel viewport.

```sh
npm test
npx --no -- playwright install chromium --only-shell
npx --no -- playwright test
```

The exclusive review proof runs at 320 and 1280 pixels on the starter's
declared fixture profile with exclusive prices. Hosted install-fixture CI
requires both cases against the packed starter.
