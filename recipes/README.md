# OpenLup Provider Recipes (Moved)

The OpenLup provider recipe catalog has graduated from this monorepo incubator into its dedicated public repository:

- **Repository:** https://github.com/openlup/recipes

## Discovering and installing recipes

Use the `@openlup/platform` CLI (`openlup recipe`) with the official registry:

```bash
# List available recipes from openlup/recipes
npx --no -- openlup recipe list --registry official

# Inspect a recipe manifest before installing
npx --no -- openlup recipe show payments/adyen --registry official

# Copy a recipe into owned/adapters/<domain>/<provider> and verify Stages 1-3 offline
npx --no -- openlup recipe add payments/adyen --registry official --verify
```

To pin a specific commit SHA or tag from `openlup/recipes`, pass `--ref <sha|tag>`.

## Documentation and contributing

- Adopter workflow: [Install or scaffold a provider recipe](../packages/core/docs/guide/how-to/extend/provider-recipes.md)
- Provider recipe contract: [Architecture and extensions](../docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#provider-recipe-contract)
- Contributing new recipes or updating existing ones: open issues and pull requests in https://github.com/openlup/recipes.
