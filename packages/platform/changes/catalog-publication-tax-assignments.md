- Added the experimental `readPublishedSkuTaxAssignments` server helper and optional `exclusive.publishedTaxClasses` quote port binding. Fresh exclusive quotes can resolve merchandise tax assignments for the exact SKU selection and its verified catalogue publications after plan admission.

Migration: Apply the native migration before configuring the binding. Return the trusted SKU IDs and an expected selection digest from `readSelection`. Use `null` to select the current publication. Handle catalogue refusals at `/plan/skus` and `/plan/expectedSelectionDigest`.
