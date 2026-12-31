# `@openlup/core` for agents

## Build a new store

Do not assemble the store from the packages. Create the ready-made one and
change its brand, products and prices:

```sh
npx @openlup/platform create my-store
```

Then follow the `AGENTS.md` inside the new store. The rest of this page is for
an application that already exists.

## Purpose and kind

Kind: `kernel`.

`@openlup/core` holds the I/O-free contracts and logic that more than one
`@openlup/*` package, or an application's composition, reads. Its only runtime
dependency is `zod`. Its kernel exports perform no I/O, read no environment and start no
process: an application binds its ports and composes it.

## Installed context lookup

With an application-local installation, run from the application root:

```sh
./node_modules/.bin/openlup-context search "subscription renewal"
```

For npm workspace hoisting, use the installed-manifest executable recipe in
[lookup settings](README.md#agent-context-lookup) from the selected application root.

The command searches core's installed reader guide under `docs/guide/`, package
`AGENTS.md`, `README.md`, declarations and exports, and `CHANGELOG.md` for upgrade
questions.

Use concise English terms or an exact symbol, then read the cited owner. Source
scans are opt-in and bounded. Read known paths directly; ranked hits do not
establish complete coverage. Core supplies the executable. See
[lookup and MCP settings](README.md#agent-context-lookup).

## Subpath maturity

<!-- generated:maturity:core -->
| Export | Role | Maturity |
| --- | --- | --- |
| `./bundle` | kernel | stable |
| `./catalog` | kernel | stable |
| `./catalog/identifiers` | kernel | stable |
| `./catalog/quantities` | kernel | experimental |
| `./commerce-status` | kernel | stable |
| `./company-identity` | kernel | experimental |
| `./fulfillment` | kernel | stable |
| `./inventory` | kernel | stable |
| `./marketing/research` | kernel | experimental |
| `./outbox` | kernel | stable |
| `./partners` | kernel | stable |
| `./payment` | kernel | stable |
| `./platform-runtime` | kernel | stable |
| `./pricing` | kernel | stable |
| `./promo` | kernel | stable |
| `./readiness` | kernel | stable |
| `./risk` | kernel | stable |
| `./shipping` | kernel | stable |
| `./standard-schema` | kernel | experimental |
| `./subscription` | kernel | stable |
| `./subscription/limits` | kernel | stable |
| `./testing` | testing | testing |
<!-- /generated:maturity:core -->

## Wiring example

```ts
import {
  createPlatformBundleRegistry,
  platformEnvSchema,
  type PlatformBundleReadiness,
  type PlatformEnvInput,
} from "@openlup/core/platform-runtime";

// Application composition: the application, not the package, owns its bundles.
const registry = createPlatformBundleRegistry({
  defaultBundleId: "self-host",
  descriptors: [
    {
      id: "self-host",
      capabilities: {
        http: "node-http",
        scheduler: "cron",
        blob: "filesystem",
        data: "postgres",
        migrations: "sql-files",
        analytics: "none",
        transactional: "smtp",
      },
      readReadiness: (env) =>
        env.APP_BASE_URL ? { ok: true } : { ok: false, error: "APP_BASE_URL is not set" },
    },
  ] as const,
});

export function readPlatformReadiness(input: PlatformEnvInput): PlatformBundleReadiness {
  const env = platformEnvSchema.parse(input);
  return registry.getBundleDescriptor(registry.resolveBundleId(env)).readReadiness(input);
}
```

## Sources and declarations

The tarball ships its TypeScript sources under `src/` and its JavaScript and
declarations under `dist/`. Each code export's `types` condition names its
declaration file, its declaration map navigates to shipped `src/`, and its
`core-source` condition names its source file; `./package.json` exports the
manifest itself, for reading the installed version. Read
those before guessing at a contract.

## Readiness codes

The checker reports `OPENLUP_E_PORT_MISSING`, `OPENLUP_E_EVENT_UNHANDLED`,
`OPENLUP_E_EVENT_DUPLICATE`, `OPENLUP_E_SCHEDULE_UNBOUND`, `OPENLUP_E_SCHEMA_BEHIND`,
`OPENLUP_E_SET_MISMATCH` and `OPENLUP_E_ENV_MISSING`. Only a `ready` report admits
its exact candidate. A host must provide complete installed metadata and selected-adapter
observations; a report does not prove ACL, function bodies or recovery.

## Using this package in an application

Read [application ownership](docs/guide/start/adopt-from-npm.md#keep-application-ownership)
and [extension seams](docs/guide/how-to/extend/choose-an-extension-seam.md).

Public handlers, policies, ports and compatible adapters need no per-function
record or upstream release. A missing seam needs a local reproducer and actual
submission authority; retain compatible serving work or a rollback compatible
with durable state while holding the dependent change. Preserve pending work and
published SQL. A guide or review receipt grants no tool or external-write rights.

First adoption and upgrade compare the actual artifact with current producer
payloads, schema, policy and bindings, including disabled branches and drift
outside extracted files. Preserve transactional enqueue, claim/acknowledgement
fences, distinct same-event effects and durable recovery. Settle nominated overlap
as `full`, `partial`, `retained` or `hold` in existing adoption evidence; move or
settle same-ID markers during ordinary refactors too. Matching APIs or a merged
contribution do not establish absorption. Read all `Migration:` blocks and keep
the exact `@openlup/*` set together.

The application owns its instructions and execution authority. Inside the
OpenLup monorepo, root `AGENTS.md` governs.

Installed package bytes remain the engine: do not autonomously patch, fork,
vendor, monkey-patch, shadow resolution or restore a copied engine. Import
only declared exports, never private source or `dist` paths.

Catalogue recipes: `node_modules/@openlup/core/docs/guide/how-to/extend/catalogue-extension.md` (offline scope and pending owners).
