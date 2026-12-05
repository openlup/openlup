# Store-owned client witness

Use a disposable extraction with its root packages installed. Copy the package,
lockfile, TypeScript project, entry page, Vite config, and `src/` from this
fixture to `owned/client/`. Strip the final `.txt` from the configuration
and TSX filenames. Copy `configurator.spec.ts.txt` to
`owned/browser/configurator.spec.ts`. Declare the unit under `host` in
`owned/storefront-proof.json`.

```json
{
  "client": {
    "directory": "owned/client",
    "buildCommand": "npm run build",
    "outputDirectory": "dist",
    "paths": ["/configure"]
  }
}
```

Install the unit with `npm --prefix owned/client ci`. Run the fixture and
PostgreSQL proof commands from the extraction. The configurator spec checks
which build served each path. Its PostgreSQL cases restart a sandbox host at
the same origin with the owned build serving the checkout path. They check
the request identity and count pending orders for that buyer.

To exercise the owned submit with the default harness, set
`routes.surfaces.checkout` and `routes.selectionEntry.one_time` to
`/configure/fixture`. Set `host.surfaceClients.checkout` and
`host.selectionEntryClients.one_time` to `"owned"`. Keep
`routes.selectionEntry.subscription` and the other surfaces as extracted.

From the extraction root, run the starter's `proof:fixture` script with
`--scenario duplicate_submit --width 1280`.

Expect a `safety_only` verdict with the default adapter and the owned build
digest. Add `?broken-submit=1` to the selection entry and rerun the same
command. It should report a failed verdict when the owned button sends no
create request.

For the managed-build control, restore the selection entry, build both
clients, and replace the managed JavaScript entry in the disposable
`dist/assets/` directory with a throwing script. Run the existing builds
through Playwright so the build step leaves the control in place.

```sh
OPENLUP_STOREFRONT_FIXTURE_ONLY=1 npx --no -- playwright test --project fixture_preview \
  --grep 'storefront proof duplicate_submit at 1280$' browser/storefront-runner.spec.ts
```

The verdict should still record a create from the owned checkout and one order. Restore the
managed bundle with `npm run build` after the control. On the reference runner
make an edit before each of three warm runs of the one-scenario fixture command.
It includes type-check and build. Record the median elapsed time.
