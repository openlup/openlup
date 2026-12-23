---
kind: feature
audience: npm
---
`npx @openlup/platform create my-store` creates a working store from the starter
of the release you run: it downloads the released inputs, extracts them, installs
the packages and prints how to start the store. It ends with the panel addresses
and, when the created release has them, the commands that create the first
operator and show a sign-in code. When the created release can start from a
brief, the output names that start before the example store. With `--json`,
`recommendedStart` is the command to run first, and `start` stays the start of
the example store. Each created store has its own Docker Compose project name in
`.env`, and the printed start commands use it, so stores on one computer share no
containers or data. Unset a `COMPOSE_PROJECT_NAME` that the shell exports before
you run other commands. `composeProject` in the JSON report has the name. `--release X.Y.Z` selects another release. If a release has no starter inputs yet, the command names the newest
earlier release that has them. The package READMEs and agent guides now begin
with this command.
