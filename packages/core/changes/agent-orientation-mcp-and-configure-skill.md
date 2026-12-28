---
kind: feature
audience: starter
---

Unify the managed `AGENTS.md` rules block across `@openlup/core`, the adopter kit, the starter template, and the thin skeleton extractor; add a one-page goal-to-command map (`docs/guide/start/goal-to-command-map.md`) and bundled store configuration skill (`skills/openlup-configure-store/SKILL.md`); emit `.mcp.json` on starter extraction with the three read-only MCP servers (`openlup-context`, `openlup-settings`, `openlup-recipe`); print the absolute target path when `extract.mjs` writes outside the working directory; and report unmounted `storeJobs` clearly in `openlup jobs doctor`.
