---
kind: fix
audience: npm
---

- Resolve `@openlup/core` from `--root` or the installed sibling package before `process.cwd()` when delegating `openlup upgrade impact`, `openlup doctor`, and `openlup agents sync`, and add `1.5.0` portable SQL advisories for closed-settlement provider attempt fencing and renewal template freshness.
