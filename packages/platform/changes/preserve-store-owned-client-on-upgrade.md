---
kind: fix
audience: npm
---

When a starter ownership inventory reserves `owned/client/`, `openlup upgrade`
refuses snapshots that manage the directory, an ancestor, or any file
inside it. Apply stops before writing any files when it finds an overlap.
