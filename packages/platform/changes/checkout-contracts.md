- Browser clients can validate checkout commands without loading the complete commerce module.

Migration: Existing imports from `@openlup/platform/commerce` keep working. After upgrading Platform, import `createCheckoutCommandSchemas`, `CHECKOUT_COMMAND_V1`, `REFERENCE_CHECKOUT_V1` and the `CheckoutCommandPersistenceResult` type from the experimental `@openlup/platform/commerce/checkout-contracts` entry. Keep the same host validators.
