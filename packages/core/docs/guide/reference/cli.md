# Command line

Find command syntax and help for the installed tools.

## `openlup`

`@openlup/platform` installs the `openlup` bin.

<!-- generated:cli:openlup -->
```text
openlup create <directory> [--release X.Y.Z] [--json]
openlup brief schema [--json]
openlup brief check <file> [--json]
openlup upgrade plan|apply --root DIR --from SNAPSHOT.json --to SNAPSHOT.json --schema-version N [--json]
openlup upgrade impact --from <version> [--to <version>] [--manifest <path>] [--rail <managed|native>] [--exclude-starter] [--include-dormant] [--format <json|markdown>] [--json] [--root DIR]
openlup doctor [--root DIR] [--receipt <path>] [--json]
openlup agents sync [--root DIR] [--check] [--json]
openlup verify [--app ./application-observations.mjs] [--checkout selection.json] [--json]
openlup catalogue schema [--json]
openlup catalogue check --packs ./owned/catalogue.json [--json]
openlup catalogue project --trusted-packs ./owned/catalogue.ts [--json]
openlup settings list|show|preview|diff|apply|explain [--help] [--json] (experimental)
openlup settings mcp [--app <module>] [--configuration <id>] [--database-url <url> | --database-url-file <path>] (experimental, read-only stdio)
openlup settings check --app <module> [--configuration <id> | --all-configurations] [--json] (experimental, offline)
openlup jobs list|show|explain|doctor [--app <module>] [--json] [--help] (experimental, read-only)
openlup recipe list|show|add|scaffold|verify|plan|doctor|mcp [--help] [--json] (experimental)

To build a new store, start with create: npx @openlup/platform create my-store. It downloads the starter store of this release, with shop, checkout, customer panel and operator panel, and installs its packages. Do not assemble the store from the packages.
Brief commands print the JSON Schema for openlup.brief/v1 and validate a store brief offline before creating or updating a store.
Upgrade snapshots use the existing AppVersionSnapshot contract. All unlisted paths are application-owned; upstream-unchanged files preserve local edits. Apply requires an exclusive maintenance window. Rerun identical inputs to resume. No SQL, package installation or hooks run.
Upgrade impact, doctor and agents sync delegate directly to the installed @openlup/core openlup-context tool offline.
Verify loads no app implicitly. --app explicitly trusts and imports application code exporting createVerificationInput(); that module must only assemble observations and read-only probes, must not write stdout, and must close its own resources before returning/report completion. The CLI does not sandbox that module. Only the supplied schema observer is invoked by diagnosis; routes and jobs never run. Supplied storefront verdicts are read, never produced.
Catalogue check reads inert JSON. Catalogue project imports an explicitly trusted module exporting catalogueConformance with the operator’s process permissions and checks an external scratch subject. PASS grants no install, migration, publication or activation authority.
Settings reads the catalogue offline by default. Connected show and preview use --database-url and explicit --app bindings where needed. Preview takes --value <json> or --value - for stdin. Settings JSON uses schemaVersion=1. A completed preview with an invalid policy exits 0, refusals exit 1, invalid syntax/input exits 64, and unavailable operations exit 74. For settings check, a missing app module or factory export exits 74, while a module that throws during loading or binding exits 1 with the cause.
Recipe commands discover, inspect, scaffold, install into owned/adapters/<domain>/<provider>, and offline-verify (manifest parity, recipe-contract isolation, platform SemVer range, and Stages 1-3 Vitest suites) provider recipes. Passing offline Stages 1-3 never claims Stage 4 live account readiness.
Jobs commands read jobs-catalog.json offline by default and inspect a composed store read-only via --app <module> exporting createJobsInput() (doctor exits 2 without --app, 1 when unhealthy).
Exit codes: 0 satisfied/completed, 1 unsatisfied/conflict, 2 unknown, 64 invalid invocation/JSON, 74 unavailable operation. JSON uses formatVersion=1, one object on stdout.
```
<!-- /generated:cli:openlup -->

For a parsed `upgrade plan` or `upgrade apply` report, read conflicts from
the top-level `conflicts` array. It is empty when the command establishes no
conflicts. Each entry retains its `path` and `reason`. Schema-range conflicts
use an empty path. The report's findings give the code, observation, cause, fix
and recheck. See [Upgrade application files](../upgrade/application-files.md)
for the observed ordinal and recovery procedure.

`verify --app` withholds application exception details. A failure assembling
observations can include the fixed starter `OPENLUP_E_STARTER_STORE_CONFIG_REQUIRED`
diagnostic in the finding's cause. Pass the selected `StoreConfig` as argument
three of `composeNativeBindings` and the optional keyring as argument four.

Supplying the experimental `ReadinessInput.storefront` field adds a `storefront`
section to the same JSON format. Its `flows` list names the installed support,
host bindings and runner evidence for each flow. Missing host bindings point
to the composition file. Proof requires every configured profile and every
channel and width the flow descriptor requires. Hosts supply the complete
`judgedVerdicts` snapshot, including retained failures and declared skips.
Legacy `verdicts` remain visible for diagnosis. Workspace verdicts are labeled
as claims. Their freshness covers the installed package set, served client
and proof-file digest. When every required slot qualifies, sell status reports
purchase continuation as proven and removes it from the proof-pending list.
The summary also reports the other selling capabilities.
Fixture proof requires a `fixture` observer. PostgreSQL sandbox proof requires
a `package` or `store` observer. A current verdict with a `refusal` earns no
proof credit. The purchase-continuation flow reports its PostgreSQL pending
activation coverage gap under `proven.gaps`, independently of the tier states.
The existing application readiness state and exit code still describe the
application composition.

## `openlup-context`

`@openlup/core` installs the `openlup-context` bin.

Search short English phrases to find current guides. Name a version to find
its upgrade notes. Search exact symbols for package exports and maturity.
Use `--package-code` to open a known installed `src/` path or discover source
linked from a guide. In a checkout, use scoped `rg` on the symbol in `src/`
and `test/` to find implementation and witnesses.

<!-- generated:cli:openlup-context -->
```text
Usage: openlup-context search <task> [--code] [--package-code] [--limit <1..50>] [--root <dir>] [--json] [-- <query...>]
       openlup-context impact --from <version> [--to <version>] [--manifest <path>] [--rail <managed|native>] [--exclude-starter] [--include-dormant] [--format <json|markdown>] [--json] [--root <dir>]
       openlup-context doctor [--root <dir>] [--receipt <path>] [--json]
       openlup-context agents-sync [--root <dir>] [--check] [--json]
       openlup-context mcp [--checkout-report <file>]
Run from the application root after installing @openlup/core.
Declaration occurrences are unverified import leads; read installed exports and examples for public specifiers and type/value usage.
In a symbol's export hit, maturity is the declared maturity (stable, experimental or testing) and deprecated: true marks a deprecated symbol; maturity is absent when the declaration is not found or when no subpath maturity is known and no `@experimental` tag applies, so read the declaration.
```
<!-- /generated:cli:openlup-context -->
