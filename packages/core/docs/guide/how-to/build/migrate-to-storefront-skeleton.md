# Migrate to the thin storefront skeleton

Requires starter 1.6.0 or later; check `.starter-origin.json`.

The `skeleton` layout mode itself is delivered by starter 1.13.0 or later.

The thin storefront skeleton separates merchant-owned code from OpenLup-managed runtime files:

- **9 consolidated files directly under `owned/`**: `store.config.ts`, `catalogue.ts`, `copy.ts`, `brief.ts`, `policies.ts`, `payment-rail.ts`, `adapters.ts`, `host-mount.ts`, and `storefront-proof.json`.
- **Pre-scaffolded browser and SSR client** under `owned/client/` (React + Vite + SSR entry).
- **Merchant-owned `package.json`** so you can add third-party UI libraries without upgrade conflicts while OpenLup reconciles `@openlup/*` version pins during `./lifecycle upgrade`.
- **Managed runtime under `_managed/`** with compatibility shims and root wrappers (`lifecycle`, `lifecycle.mjs`, `ownership.json`, `Dockerfile`, `compose.yaml`).
- **Retired duplicate vanilla-TS shopper pages** while retaining `/operator` under `_managed/client/pages/operator.ts`.

## Start a new store on the thin skeleton

### From a published release (`1.13.0+`)

Extract a released starter (`--mode released --manifest ... --lockfile ...`), install its lockfile, and scaffold the thin skeleton:

```sh
./lifecycle scaffold skeleton /path/to/my-store
cd /path/to/my-store
./lifecycle origin
npm install
```

Check that the skeleton reports the parent’s current release and source
revision. After an upgrade, `parentOrigin` in the new `.starter-origin.json`
retains the parent’s original extraction version and revision. A reconstructed
parent produces a reconstructed skeleton. The skeleton adds lint dependencies,
so commit the new lock after checking the three OpenLup versions. Use
`npm ci` for subsequent installs.

Starters with the parent-origin check need access to the public manifest and
lockfile for the original release, both ends of the last upgrade and the
current release. If a pair is unavailable, use a fresh full extraction of
the current release with both inputs. For `starter_origin_invalid`, finish
any pending upgrade, remove duplicate or aliased OpenLup dependencies and
run `npm ci` in the parent. Use a clean extraction if managed files changed.
Keep local tarball candidates in the full layout to preserve their bindings.

Some earlier starters, including 1.15.0 and 1.16.0, can produce a skeleton
that reports `local-candidate` and a null version from an installed release.
Keep that directory and extract the matching full release beside it. Compare
the templates and port your owned changes. Stay on the full layout for that
release. Never guess or edit the recorded version.

### From a local monorepo source checkout

Extracting directly from the monorepo pins `@openlup/*` to local `artifacts/` tarballs. Pack the workspace packages first and bind them with `./lifecycle candidate`:

```sh
# In the openlup monorepo:
node --experimental-strip-types scripts/packages/packages-check.ts --out /tmp/openlup-packs --release-set <version>
node examples/neutral-store/extract.mjs /path/to/my-store --skeleton

# In /path/to/my-store:
./lifecycle candidate /tmp/openlup-packs/openlup-core-*.tgz /tmp/openlup-packs/openlup-outbox-*.tgz /tmp/openlup-packs/openlup-platform-*.tgz
npm ci
```

Run the standard checks:

```sh
npx --no -- eslint
node _managed/client-unit.mjs typecheck
node _managed/client-unit.mjs build
node _managed/client-unit.mjs build:fixture
./lifecycle proof fixture
```

## Move an existing starter store

1. Upgrade your existing store to starter `1.13.0` or later (`./lifecycle upgrade --to 1.13.0`) and verify `.starter-origin.json` reports `upgrade.to` `>= 1.13.0` (or `setVersion` `>= 1.13.0` when originally extracted from `1.13.0+`).
2. Start from a clean full extraction of the matching release and run
   `./lifecycle scaffold skeleton ../my-store-skeleton` beside your store.
   Keep the original application intact. The scaffold generates a new client
   and combines modules in a fixed order. In starters with the transfer check,
   `starter_skeleton_port_required` identifies the file that stopped the transfer.
   Install missing TypeScript with `npm ci --include=dev` in the full starter.
   For custom files, use a clean parent and transfer your edits by hand.
   This includes an existing owned client, extra files, custom operation
   contracts, changed imports or re-exports, dynamic dependencies and names
   that would collide in a combined file. Check the reported reference and
   the declarations in the other modules listed below. For example, a local
   `Math` in the store configuration would change what `Math.max` calls in
   subscription editing. Rename the local binding and its uses when porting.
3. Port your customizations from the previous `owned/*` files into the 9 consolidated `owned/*` files:
   - `owned/store.config.ts`: store, renewal, quote, acquisition addresses, and subscription editing configuration.
   - `owned/catalogue.ts`: catalogue definitions and conformance rules.
   - `owned/copy.ts`: market locales and localized storefront/editor/quote/renewal copy.
   - `owned/policies.ts`: acquisition, renewal, shipping, and settings-host policies.
   - `owned/payment-rail.ts`: payment adapter and element bindings.
   - `owned/adapters.ts`: email, fulfillment, invoicing, tax, and demo-seed adapters.
   - `owned/host-mount.ts`: custom `store.*` operations and `providerBindings` / `providerWebhookRoutes`.
     Move the schemas and type augmentations from `owned/operation-types.ts`
     and all imported modules together, including hidden files and JSON data.
     If you keep the contracts in a separate module, re-export them from
     `owned/host-mount.ts`. Adjust relative imports to reach `_managed/shared/`
     and `_managed/host/`. Run `node _managed/client-unit.mjs typecheck`
     and exercise each operation with valid and invalid inputs.
   - `owned/storefront-proof.json`: owned client mount declaration and proof configurations.
4. Copy your `owned/client/**` components and any custom `public/media/**` assets into the skeleton, and merge your extra dependencies into the skeleton's merchant-owned `package.json`.
5. Run the skeleton's `lint`, `typecheck`, `build`, `proof:fixture`, and `states:sheet` scripts, then verify against an external publish gate (`./lifecycle proof fixture --target-url <origin>` and `./lifecycle proof postgres --target-url <origin> --database-url <url>`).

## Guardrails and typed operations

The skeleton ships an `eslint.config.mjs` powered by `createStorefrontEslintConfig` from `@openlup/platform/lifecycle` (`@experimental`, available starting in `1.13.0`). It serves as a fast-feedback DX guardrail that flags common accidental server/database/host/Node imports, direct `fetch('/api/actions/...')` calls, and minor-unit monetary arithmetic (`* 100` / `/ 100`) in `owned/client/src/**`, while allowing `React.lazy`, browser-safe `@openlup/platform/pricing/browser`, third-party UI libraries, and ordinary UI math. The hard security boundary for untrusted storefronts remains the external `--target-url` publish gate run from a pristine runner.

Use the typed `act` and `actWithNewKey` helpers exported from `@starter/shared/transport` together with `OperationInput` and `OperationValue` (exported from `@starter/shared/api` and re-exported as types from `owned/client/src/bindings.ts`) for compile-time checking across all managed starter operations and `StoreOperationTypes` augmentations.

## Upgrades

`.starter-origin.json` records `"profile": "skeleton"`. When `./lifecycle upgrade` runs against a later starter release, `starter-upgrade.mjs` projects the release snapshot into the `_managed/` layout automatically so managed runtime updates apply with zero conflicts while preserving your 8 `owned/*` files, `owned/client/**`, and merchant `package.json`.

See also: [Own the client](own-the-client.md), [Customize the starter store](customize-the-starter.md), [Starter ownership](../../concepts/starter-ownership.md).
