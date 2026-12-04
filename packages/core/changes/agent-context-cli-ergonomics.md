---
kind: fix
audience: npm
---

`openlup-context` improves CLI argument handling and subcommand ergonomics:
`openlup-context search` now accepts `--root <dir>` and the `--` end-of-options
separator for queries starting with `-`, option parsing rejects missing or
flag-like values with actionable errors, and every subcommand provides dedicated
`--help` / `-h` output.
