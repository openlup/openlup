- Use `@openlup/core/catalog/identifiers` for catalogue identifier validation without loading quantity or subscription logic.

Migration: Existing `@openlup/core/catalog` imports keep working. Browser code can use the smaller entry after upgrading Core. The accepted formats stay the same.
