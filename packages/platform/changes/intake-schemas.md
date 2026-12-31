- Browser clients can load the order review, operator order and acquisition schemas through two smaller experimental entries.

Migration: Existing imports from `@openlup/platform/commerce` and `@openlup/platform/marketing` keep working. After upgrading Platform, use `@openlup/platform/commerce/read-contracts` for review and operator order schemas and `@openlup/platform/marketing/read-contracts` for acquisition responses. Keep type imports on the existing contracts entries.
