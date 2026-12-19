Checkout observations can retain a validated box and renewal groups.
When reading observed lines, check for a bundle before reading its SKU.
Existing single-schedule SKU observations require no changes.

Migration: When inspecting a v2 line, replace unconditional reads of
`line.sku` with `line.bundle ? line.bundle.code : line.sku` for display.
Keep the full bundle choices when reporting a validated selection. Older
SKU-only goals and observations require no changes.
