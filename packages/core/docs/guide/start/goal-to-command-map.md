# Goal-to-command map

Requires starter 1.18.0 or later; check `.starter-origin.json`.

Find the right command, MCP server, owned file, and guide page for common store-building and maintenance tasks. Every command below runs from the application root after installing dependencies, and works offline without an MCP client.

## Common goals

| Goal | Command or workflow | Owned entry point | Guide |
| --- | --- | --- | --- |
| Find a package seam, export, or error code | `./node_modules/.bin/openlup-context search "<English task or symbol>"` | Installed `@openlup/*` docs and declarations | [Command line](../reference/cli.md) |
| Inspect the brief schema or validate a brief offline | `npx --no -- openlup brief schema` and `npx --no -- openlup brief check brief.json --json` | `brief.json` | [Start a store from a brief](store-from-a-brief.md) |
| Create or update a store from a description | Write `brief.json`, then run `./lifecycle up --brief brief.json` (add `--operator <email>` to bootstrap the first operator) | `brief.json` (generates `owned/brief.ts`) | [Start a store from a brief](store-from-a-brief.md) |
| Find, inspect, or preview a business setting | `./lifecycle settings list\|show\|explain\|check\|diff\|preview` (or `npm --silent run settings -- list --goal "<goal>"`) | `owned/settings-host.ts` and `owned/store.config.ts` | [Configure settings](../how-to/operate/configure-settings.md) |
| Validate owned configuration after an edit | `./lifecycle settings check --configuration <id>` (or `npm --silent run settings -- check --configuration <id>`) and `npm run typecheck` | `owned/` | [Configure settings](../how-to/operate/configure-settings.md) |
| Browse, install, or verify a provider recipe | `npx --no -- openlup recipe list --include-platform` (add `--registry official` for the official catalog), `show`, `add`, `verify`, `doctor` | `owned/adapters/` | [Install or scaffold a provider recipe](../how-to/extend/provider-recipes.md) |
| Run the local UI edit loop with fixture data | `npm run dev -- --data-mode fixture` and `./lifecycle preview --states --json` | `owned/client/` or `owned/fragments.ts` | [Customize the starter store](../how-to/build/customize-the-starter.md) |
| Customize full storefront pages or routes | `./lifecycle scaffold client`, then edit views and tokens | `owned/client/` | [Own the client](../how-to/build/own-the-client.md) |
| Start the local store and create the first operator | `./lifecycle up`, then once `./lifecycle operator <email>` and `./lifecycle sign-in-code <email>` | `owned/store.config.ts` (`.starter-origin.json` is generated/read-only) | [Customize the starter store](../how-to/build/customize-the-starter.md) |
| Check readiness and storefront proofs | `./lifecycle readiness --json`, `./lifecycle proof --json`, `npm run proof:fixture`, and `./lifecycle verify --json` | `owned/storefront-proof.json` | [Command line](../reference/cli.md) |
| Inspect background jobs and schedules | `npx --no -- openlup jobs list --json`, `show <id> --json`, `explain <code> --json`, `doctor --app ./host/store-jobs.ts --json` | `owned/host-mount.ts` | [Background jobs](../how-to/operate/background-jobs.md) |
| Check package parity, Node version, and imports | `npx --no -- openlup doctor --json` | `package.json` and `package-lock.json` | [Upgrade an application](../upgrade/README.md) |
| Plan or apply an `@openlup/*` upgrade | `npx --no -- openlup upgrade impact --from <previous> --format markdown`, `./lifecycle upgrade --to <target> --plan` | `ownership.json` and `AGENTS.md` | [Upgrade application files](../upgrade/application-files.md) |
| Verify managed `AGENTS.md` rules have not drifted | `npx --no -- openlup agents sync --check` | `AGENTS.md` | [Adopt OpenLup from npm](adopt-from-npm.md) |

## Read-only MCP servers

Starter extraction writes a root MCP configuration file (added in starter 1.24.0; earlier starters can add the same server entries manually) for three read-only stdio MCP servers. All three are optional helpers; every underlying capability is available directly through the CLI commands above.

| Server key | Command | Purpose |
| --- | --- | --- |
| `openlup-context` | `npx --no -- openlup-context mcp` | Search installed guides, exports, and declarations; analyze upgrade impact |
| `openlup-settings` | `npm --silent run settings -- mcp` | List, show, explain, check, and preview business settings |
| `openlup-recipe` | `npx --no -- openlup recipe mcp` | Discover, inspect, and plan provider recipes |

## Bundled agent skills

Installed `@openlup/core` packages ship task-focused skills under `node_modules/@openlup/core/skills/`:

- `openlup-configure-store/SKILL.md` — orient, configure through `brief.json` and `openlup settings` before editing UI code, start, and verify a store.
- `openlup-upgrade/SKILL.md` — analyze impact, upgrade matching `@openlup/*` pins, run `doctor`, refresh `AGENTS.md`, and run characterization tests.
