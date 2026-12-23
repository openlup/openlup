---
kind: feature
audience: npm
---
`npx @openlup/platform create my-store` creates a working store from the starter
of the release you run: it downloads the released inputs, extracts them, installs
the packages and prints how to start the store. `--release X.Y.Z` selects another
release. If a release has no starter inputs yet, the command names the newest
earlier release that has them. The package READMEs and agent guides now begin
with this command.
