---
kind: fix
audience: npm
---
### Verify release manifest, npm integrity, and pinned starter digests in `openlup create`

- Verify `manifest.json` (`schemaVersion: 2`, exact `@openlup/{core,outbox,platform}` release entries, and SHA-512 integrities), `package-lock.json` package pins, npm registry package metadata, safe tar entry paths/types, and pinned `openlupStarterSnapshots` `extractor` / `rules` / `snapshot` digests before extracting or executing downloaded starter code.
