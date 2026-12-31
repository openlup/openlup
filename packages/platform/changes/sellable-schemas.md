- Browser clients can validate sellable items, profiles and list responses without loading the catalog host.

Migration: Existing imports from `@openlup/platform/catalog` keep working. After upgrading Platform, use the experimental `@openlup/platform/catalog/read-contracts` entry for the three sellable schemas. Keep types and the wire version on `@openlup/platform/catalog/contracts`.
