---
kind: action_required
audience: npm
---
### Raise minimum Node.js runtime to >=24.22.1 (security-hardening)

- Raise the minimum supported Node.js runtime in `@openlup/core` `engines.node` to `>=24.22.1` under `SECURITY.md`'s `security-hardening` exception, update the starter container image pin to `node:24.24.0-bookworm-slim` (bundling npm `11.21.3`), and enforce full `major.minor.patch` `engines.node` minimums in `openlup-context doctor`.

Migration: Previously `@openlup/core` declared `engines.node: ">=24"` (admitting Node `24.0.0` through `24.22.0`). This release narrows `engines.node` to `>=24.22.1` under `SECURITY.md` (`security-hardening`) and rejects earlier Node `24.x` runtimes in `openlup-context doctor`. Before installing or upgrading to this release, upgrade local, CI, and production Node.js runtimes to `>=24.22.1` (`24.24.0` recommended).
