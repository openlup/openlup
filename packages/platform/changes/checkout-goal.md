Version 2 checkout goals accept a box, renewal groups and an optional
expected purchase total. Check for a bundle before reading a line SKU.
Inspect the verification findings for missing component, promotion and
group evidence. A valid selection alone cannot establish readiness.

Migration: When inspecting a v2 line, replace unconditional reads of
`line.sku` with `line.bundle ? line.bundle.code : line.sku` for display.
Keep the full bundle choices when reporting a validated selection. Older
SKU-only goals and observations require no changes.
