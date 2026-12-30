- Import `MAX_CADENCE_DAYS` from `@openlup/core/subscription/limits` to check a cadence without loading the subscription engine.

Migration: Existing imports from `@openlup/core/subscription` keep working. Switch browser code to the smaller entry after upgrading Core. The accepted range is unchanged.
