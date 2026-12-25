---
kind: fix
audience: npm
---
### Verify release manifest, npm integrity, and pinned starter digests in `openlup create`

- Verify `manifest.json` (`schemaVersion: 2`, exact `@openlup/{core,outbox,platform}` release entries, and SHA-512 integrities), `package-lock.json` root and package pins, live npm registry package metadata, pinned `openlupStarterSnapshots` availability, and streaming tar entry paths and types before extracting archives to disk.
- Verify extracted starter files and helper scripts (`extractor` digest), `AGENTS.template.md` rules (`rules` digest), and when present in historical or current release archives, `release-inputs/.../snapshot.json` (`snapshot` digest) before invoking `extract.mjs`.
