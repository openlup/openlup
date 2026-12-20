// Single-source recipe manifest validation backed by @openlup/platform/recipe-guardrails.
import { validateFileListUniqueness } from "./fsUtils.mjs";

// eslint-disable-next-line openlup/import-boundaries -- the installed CLI reads its built recipe-guardrails module via package imports
export const recipeGuardrails = await import("#recipe-guardrails");

export function validateManifestShape(manifest) {
  const result = recipeGuardrails.validateRecipeManifest(manifest);
  const errors = [...result.errors];

  if (
    manifest &&
    typeof manifest === "object" &&
    !Array.isArray(manifest) &&
    manifest.files &&
    typeof manifest.files === "object" &&
    Array.isArray(manifest.files.allFiles)
  ) {
    const uniquenessErr = validateFileListUniqueness(manifest.files.allFiles);
    if (uniquenessErr) errors.push(uniquenessErr);
    if (!manifest.files.allFiles.includes("recipe.json")) {
      errors.push('files.allFiles must include "recipe.json".');
    }
  }

  return errors;
}
