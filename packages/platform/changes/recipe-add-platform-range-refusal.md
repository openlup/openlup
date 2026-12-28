---
kind: fix
audience: starter
---

Refuse incompatible `openlupPlatformRange` manifests in `openlup recipe add` with exit `1` and `OPENLUP_E_RECIPE_PLATFORM_RANGE` before reading remaining recipe files or mutating the destination directory, matching `openlup recipe plan` and `openlup recipe verify`.
