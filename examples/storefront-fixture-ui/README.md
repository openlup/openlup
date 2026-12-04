# React checkout on the OpenLup fixture host

Follow the fixture cart through buyer details, order review and payment status. The review uses the host’s quote. The payment status comes from the host, including after a reload or when opening a recovery link. The example uses the `supplements` configuration’s one-time purchase flow.

## Run from the repository root

This example uses Node 24, the extracted starter at `.context/blind/store`, the two OpenLup 1.5.1 tarballs at `.context/blind/packages`, and the cached dependencies in `package-lock.json`. The browser proof requires Playwright’s Chromium headless shell to be present in its cache.

```sh
gated() {
  ai-resource-gate run --wait --queue-timeout 5400 --pool-size 1 openlup:local-tests -- \
    npm run safe:run -- exec --skip-gh -- "$@"
}
gated npm --prefix examples/storefront-fixture-ui install --prefer-offline --offline
gated npm --prefix examples/storefront-fixture-ui run build
gated npm --prefix examples/storefront-fixture-ui run proof
```

The proof starts the extracted starter on a free loopback port using `--data-mode fixture --static-root` and serves the example’s `dist` directory. It drives `reload_pending_attempt` at 320 pixels. The runner compares a normal reload with a control that blocks checkout reads and creates after reload. The fixture ledger supplies the attempt and capture counts. A second browser test opens fixture recovery links and checks the refusal announcement for an expired link.

To browse the example by hand, start the same host and visit `/api/fixtures/state/cart.with_selection` on the origin it prints. Visit `/api/fixtures/state/checkout.declined` for a staged recovery link.

```sh
gated npm --prefix .context/blind/store start -- --data-mode fixture --configuration supplements \
  --port 0 --static-root "$PWD/examples/storefront-fixture-ui/dist"
```

## Source boundaries

- `main.jsx` owns the React routes, checkout steps, live regions and `useSyncExternalStore` hook.
- `checkout.js` binds the installed controller to the starter’s actions. It keeps the continuation UUID and purchase fingerprint in tab storage. A token recovery link has its own in-memory continuation. The fixture authority owns payment settlement.
- `storefront-adapter.js` arranges details and review with the field anchors and two local selectors. The runner finds **Place order** by anchor and **Continue to payment** by selector.

The fixture tier exercises scripted payment and reload behavior. A database-backed checkout and provider payment element require their own bindings and proof.
