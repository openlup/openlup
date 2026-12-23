---
kind: fix
audience: npm
---
`openlup recipe plan`, `add` and `doctor` now say whether your store calls the
seam that a recipe names. Before, they pointed to seams that the starter refuses
or does not have, and reported success. `doctor` now exits `1` with
`OPENLUP_E_RECIPE_SEAM_NOT_CALLED` for such a recipe. `plan` and `add` show
`OPENLUP_W_RECIPE_SEAM_NOT_CALLED`, the working seam if there is one, and how
else you can use the recipe. For a wrongly named tax or shipping seam, they show
the real name. `openlup recipe scaffold` now writes the real names too.

Migration: The commands read `providerSeams` in the starter's managed
`ownership.json`, which the managed upgrade adds. Until then, and in a custom
host, they report `OPENLUP_W_RECIPE_SEAM_UNKNOWN` and do not fail. If `doctor`
starts to fail in CI, call the recipe from your own store operation or store
job, or remove it.
