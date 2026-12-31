- UI code can import method handoff and recovery types without adapter or test declarations.

Migration: Existing `@openlup/platform/payments/contracts` imports keep working. After upgrading Platform, use `import type` from the experimental `@openlup/platform/payments/read-contracts` for repair views. The host still supplies the method port.
