---
kind: feature
audience: npm
---
The starter can check essential store actions during local verification
and before admitting an external storefront proof. A missing registration
identifies the action and the file to repair.

Migration: To opt in after upgrading the managed starter, add distinct
`store.*` names to `host.requiredOperations` in `owned/storefront-proof.json`.
Keep the same declaration in the trusted proof runner. Omitting the list
preserves the existing checks. No database or policy change is required.
