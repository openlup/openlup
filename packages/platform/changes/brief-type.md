- Import the checked store brief type without loading the CLI or file readers.

Migration: After upgrading Platform, use `import type { StoreBrief } from '@openlup/platform/lifecycle/contracts'`. The existing type and `checkStoreBrief` stay available from `@openlup/platform/lifecycle`.
