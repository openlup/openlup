- Browser clients can validate sellable items, profiles and list responses without loading the catalog host.

Migration: Existing imports from `@openlup/platform/catalog` keep working. After upgrading Platform, use the experimental `@openlup/platform/catalog/read-contracts` entry for the three sellable schemas. The same entry provides the sellable types, wire version and `CatalogPublicationReadResult`. Existing imports from `@openlup/platform/catalog/contracts` remain available.
