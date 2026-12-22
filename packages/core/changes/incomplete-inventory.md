---
kind: fix
audience: npm
---
`checkReadiness` keeps incomplete loader inventory unknown and blocking.
It reports observed conflicts separately. Supply the full loader inventory
before treating an unobserved package or contribution as missing.
Schema probes now require a single valid matching package record and a
compatible selection, including for whole-package contributions.
