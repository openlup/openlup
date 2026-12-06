### Storefront proof requirements

The storefront scenarios reference lists the installed proof requirements and
their reasons by flow and tier. The package uses the same declarations for
verification, runner lookup, fixture states and selling capability claims.

Migration: Keep the same imports from `@openlup/platform/lifecycle` and
`@openlup/platform/storefront/testing`. The API reports now follow the
declarations into an internal module. Existing imports, proof files and
fixture addresses continue to work.
