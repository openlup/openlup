// Recipe manifest shape validation for `openlup recipe`.
import {
  ALLOWED_SDK_POLICIES,
  ALLOWED_STATUSES,
  ALLOWED_WEBHOOK_AUTH,
  CONTRACT_IMPORT_PATTERN,
  EGRESS_ORIGIN_PATTERN,
  PROVIDER_KIND_PATTERN,
  RECIPE_ID_PATTERN,
} from "./constants.mjs";
import { validateFileListUniqueness } from "./fsUtils.mjs";

export function validateManifestShape(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["recipe.json must be a JSON object."];
  }
  if (manifest.schemaVersion !== 1) errors.push("schemaVersion must equal 1.");
  if (typeof manifest.id !== "string" || !RECIPE_ID_PATTERN.test(manifest.id)) {
    errors.push("id must match <domain>/<provider> lowercase two-segment slug pattern.");
  }
  if (typeof manifest.domain !== "string" || !/^[a-z0-9-]+$/u.test(manifest.domain)) {
    errors.push("domain must be a lowercase slug.");
  }
  if (typeof manifest.providerKind !== "string" || !PROVIDER_KIND_PATTERN.test(manifest.providerKind)) {
    errors.push("providerKind must match ^[a-z][a-z0-9_-]{1,47}$.");
  }
  if (typeof manifest.displayName !== "string" || manifest.displayName.trim().length < 2) {
    errors.push("displayName must be a non-empty string.");
  }
  if (
    typeof manifest.summary !== "string" ||
    manifest.summary.trim().length < 10 ||
    manifest.summary.length > 240
  ) {
    errors.push("summary must be between 10 and 240 characters.");
  }
  if (!ALLOWED_STATUSES.has(manifest.status)) {
    errors.push(`status must be one of: ${[...ALLOWED_STATUSES].join(", ")}.`);
  }
  if (typeof manifest.openlupPlatformRange !== "string" || !manifest.openlupPlatformRange.trim()) {
    errors.push("openlupPlatformRange must be a non-empty SemVer range.");
  }
  if (
    typeof manifest.testedAgainstPlatformVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(manifest.testedAgainstPlatformVersion)
  ) {
    errors.push("testedAgainstPlatformVersion must be a valid SemVer string.");
  }
  if (
    !Array.isArray(manifest.contractImports) ||
    manifest.contractImports.length === 0 ||
    !manifest.contractImports.every((imp) => typeof imp === "string" && CONTRACT_IMPORT_PATTERN.test(imp))
  ) {
    errors.push("contractImports must be a non-empty array of public @openlup/(core|platform|outbox) subpaths.");
  }
  if (
    !manifest.conformanceRunner ||
    typeof manifest.conformanceRunner !== "object" ||
    typeof manifest.conformanceRunner.importPath !== "string" ||
    !CONTRACT_IMPORT_PATTERN.test(manifest.conformanceRunner.importPath) ||
    typeof manifest.conformanceRunner.exportName !== "string" ||
    !manifest.conformanceRunner.exportName.trim()
  ) {
    errors.push("conformanceRunner must declare valid importPath and exportName.");
  }
  if (!ALLOWED_SDK_POLICIES.has(manifest.sdkPolicy)) {
    errors.push("sdkPolicy must be a valid recipe-contract sdkPolicy value.");
  }
  if (
    !Array.isArray(manifest.egressOrigins) ||
    manifest.egressOrigins.length === 0 ||
    !manifest.egressOrigins.every((origin) => typeof origin === "string" && EGRESS_ORIGIN_PATTERN.test(origin))
  ) {
    errors.push("egressOrigins must be a non-empty array of pinned https:// origins.");
  }
  if (!ALLOWED_WEBHOOK_AUTH.has(manifest.webhookAuth)) {
    errors.push("webhookAuth must be a supported authentication mode.");
  }
  if (
    !manifest.liveQualification ||
    typeof manifest.liveQualification !== "object" ||
    typeof manifest.liveQualification.checklist !== "string"
  ) {
    errors.push("liveQualification.checklist is required.");
  }
  if (
    !manifest.files ||
    typeof manifest.files !== "object" ||
    !Array.isArray(manifest.files.allFiles) ||
    manifest.files.allFiles.length === 0
  ) {
    errors.push("files.allFiles must be a non-empty array of unique relative paths.");
  } else {
    const uniquenessErr = validateFileListUniqueness(manifest.files.allFiles);
    if (uniquenessErr) errors.push(uniquenessErr);
    if (!manifest.files.allFiles.includes("recipe.json")) {
      errors.push('files.allFiles must include "recipe.json".');
    }
    for (const key of ["serverEntry", "conformanceTest", "mountProofTest", "liveQualificationDoc"]) {
      const value = manifest.files[key];
      if (typeof value !== "string" || !manifest.files.allFiles.includes(value)) {
        errors.push(`files.${key} must be listed inside files.allFiles.`);
      }
    }
    if (manifest.files.clientContract !== undefined) {
      if (typeof manifest.files.clientContract !== "string" || !manifest.files.allFiles.includes(manifest.files.clientContract)) {
        errors.push("files.clientContract, when declared, must be listed inside files.allFiles.");
      }
    }
  }
  return errors;
}
